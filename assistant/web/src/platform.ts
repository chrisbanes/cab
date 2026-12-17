/** The page runs on an iPhone or iPad, which reports itself as a Mac when asked for desktop sites. */
export const onIos = () =>
  /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.userAgent.includes("Macintosh") && navigator.maxTouchPoints > 1);
