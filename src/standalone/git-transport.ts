import { isGitLabProjectPath } from "../core/github-source.js";

/**
 * Answers Git's credential request only for the verified repository over HTTPS on the request's
 * host (`CAB_PUSH_HOST`), with the token from the child's environment; any other host, protocol or
 * path, and an empty host, gets no answer. The username is `CAB_PUSH_USERNAME`, which defaults to
 * GitHub's `x-access-token`.
 */
export const pushCredentialHelper = `!f() { test "$1" = get || exit 0; while IFS== read -r k v; do case "$k" in protocol) p=$v;; host) h=$v;; path) q=$v;; esac; done; test "$p" = https && test -n "$CAB_PUSH_HOST" && test "$h" = "$CAB_PUSH_HOST" && test "$q" = "$CAB_PUSH_PATH" || exit 0; echo "username=\${CAB_PUSH_USERNAME:-x-access-token}"; echo "password=$CAB_PUSH_TOKEN"; }; f`;

const repositoryPath = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
export type TransportCodeHost = "github" | "gitlab";
/**
 * The credential username for a verified repository path on a code host, or null when the path is
 * invalid there. `oauth2` takes both GitLab OAuth tokens and personal access tokens.
 */
export function transportUsername(
  codeHost: TransportCodeHost | undefined,
  nameWithOwner: string,
): string | null {
  if (codeHost === "gitlab")
    return isGitLabProjectPath(nameWithOwner) ? "oauth2" : null;
  return repositoryPath.test(nameWithOwner) ? "x-access-token" : null;
}
// shortcut: no port in host, upgrade if a self-managed host needs one. One label is allowed, as in gitLabHostSchema.
export const hostName =
  /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
