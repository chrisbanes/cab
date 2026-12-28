require "fileutils"

HOMEBREW_TAP = "chrisbanes/tap"
CASK = "#{HOMEBREW_TAP}/cab"
CASK_FILE = "Casks/cab.rb"

# The app is only a client: uninstalling it leaves the cab-assistant service and its data alone.
def homebrew_cask(version:, checksum:)
  <<~CASK
    cask "cab" do
      version "#{version}"
      sha256 "#{checksum}"

      url "https://github.com/chrisbanes/cab/releases/download/mac-v\#{version}/cab-\#{version}-arm64.dmg"
      name "cab"
      desc "Answer questions from your agents in a window or the menu bar"
      homepage "https://github.com/chrisbanes/cab"

      depends_on arch: :arm64
      depends_on macos: :tahoe

      app "cab.app"

      uninstall quit: "dev.chrisbanes.cab"
    end
  CASK
end

# Publishes the release only once its cask passes the audit, and pushes the cask only once
# Homebrew has installed the published app as an operator would, quarantine included.
def update_homebrew_tap(version:, checksum:, tap_token:, app_directory:, &publish_release)
  UI.user_error!("Homebrew tap update requires a release publication block") if publish_release.nil?

  installed = false
  sh("brew", "tap", HOMEBREW_TAP)
  tap_directory = sh("brew", "--repository", HOMEBREW_TAP).strip
  cask_path = File.join(tap_directory, CASK_FILE)
  FileUtils.mkdir_p(File.dirname(cask_path))
  File.write(cask_path, homebrew_cask(version: version, checksum: checksum))

  # Homebrew loads a cask from another tap only once it is trusted; this trusts no other cask.
  sh("brew", "trust", "--cask", CASK)
  sh("brew", "audit", "--cask", "--strict", CASK)
  publish_release.call

  3.times do |attempt|
    installed = sh("brew", "install", "--cask", "--appdir=#{app_directory}", CASK) do |status, _result, _command|
      status.success?
    end
    break if installed

    sh("brew", "uninstall", "--cask", "--force", CASK) { |_status, _result, _command| nil }
    sleep(15) if attempt < 2
  end
  UI.user_error!("Homebrew could not install the published cask after three attempts") unless installed

  app_path = File.join(app_directory, "cab.app")
  sh("xattr", "-p", "com.apple.quarantine", app_path)
  sh("codesign", "--verify", "--deep", "--strict", "--verbose=2", app_path)
  sh("spctl", "--assess", "--type", "execute", "--verbose=4", app_path)

  sh("git", "-C", tap_directory, "add", "--", CASK_FILE)
  sh("git", "-C", tap_directory, "diff", "--cached", "--check")
  changed_paths = sh("git", "-C", tap_directory, "diff", "--cached", "--name-only").strip
  return if changed_paths.empty?

  UI.user_error!("Tap update must change only #{CASK_FILE}") unless changed_paths == CASK_FILE
  sh("git", "-C", tap_directory, "config", "user.name", "github-actions[bot]")
  sh("git", "-C", tap_directory, "config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com")
  sh("git", "-C", tap_directory, "commit", "-m", "Update cab to #{version}")

  FastlaneCore::Helper.with_env_values("GH_TOKEN" => tap_token) do
    sh("gh", "auth", "setup-git")
    sh("git", "-C", tap_directory, "push", "origin", "HEAD:main")
  end
ensure
  if installed
    sh("brew", "uninstall", "--cask", "--force", CASK) { |_status, _result, _command| nil }
  end
  sh("brew", "untap", HOMEBREW_TAP) { |_status, _result, _command| nil }
end
