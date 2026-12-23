/**
 * The names the management routes accept in their `:name` path, shared by the
 * route check (`validateAppName`) and by whatever builds such a path.
 */

/**
 * Valid app name for a :name ROUTE PARAM — deliberately looser than
 * APP_NAME_RE, because folder-drop persists a directory name almost verbatim
 * (path-parser only bars empty/`.`/`..`/leading-dot/known-dirs). It must not
 * 400 an existing app on its own management routes, so the first char allows
 * a leading `_`/`-` (e.g. `_worker`, `-cache`) and dots are allowed mid-name
 * (`my.app`). Leading `.` stays barred (not in the first-char class) and
 * `..`/path separators are still rejected by PATH_TRAVERSAL_RE below.
 *
 * It is INTENTIONALLY stricter than folder-drop in two safe ways: it rejects
 * spaces/other punctuation and caps length at 64. Those are pathological
 * directory names; bounding them on a URL param is defense-in-depth, not a
 * regression of any realistic app.
 */
export const APP_NAME_PARAM_RE = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,63}$/;

/** Characters that could enable path traversal */
export const PATH_TRAVERSAL_RE = /\.\.|[/\\]/;

/** Whether a route accepts `name`, and so whether it can be put into a path. */
export function isRouteAppName(name: string): boolean {
  return !PATH_TRAVERSAL_RE.test(name) && APP_NAME_PARAM_RE.test(name);
}
