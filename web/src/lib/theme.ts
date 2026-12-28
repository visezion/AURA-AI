/** Where the light/dark choice is saved in the browser. */
export const THEME_KEY = "aura-theme";

/**
 * Runs before the page paints (inlined in the root layout): applies the saved choice, or the computer's setting
 * when nothing is saved, so there is no flash of the wrong theme. Follows system changes until the user picks one.
 */
export const THEME_INIT_SCRIPT = `(function(){try{var k="${THEME_KEY}",m=matchMedia("(prefers-color-scheme: dark)"),c=document.documentElement.classList;function a(){var t=localStorage.getItem(k);c.toggle("dark",t==="dark"||(t!=="light"&&m.matches))}a();m.addEventListener("change",a)}catch(e){}})()`;
