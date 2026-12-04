import "@/index.css";

// One app, two shapes: the full client on a computer, a remote for it on a phone.
// Each is loaded on demand so neither carries the other's code at startup.
const isPhone =
  /iPhone|iPad|iPod|Android/.test(navigator.userAgent) ||
  // iPadOS calls itself a Mac.
  (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

const root = document.getElementById("root") as HTMLElement;

if (isPhone) {
  import("@/mobile").then(({ startMobileApp }) => startMobileApp(root));
} else {
  import("@/desktop").then(({ startDesktopApp }) => startDesktopApp(root));
}
