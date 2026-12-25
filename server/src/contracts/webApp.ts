/**
 * Header the web app puts on its API requests. A page from another app can
 * use the signed-in browser's session but can't add a header, so the server
 * refuses changes that come without it.
 */
export const WEB_APP_HEADER = "X-H-Tosho-Web-App";

/** `code` of the reply to a request refused for lacking the header. */
export const NOT_FROM_WEB_APP = "not-from-web-app";

/** Header with the server's version, on replies to a signed-in browser. */
export const VERSION_HEADER = "X-H-Tosho-Version";
