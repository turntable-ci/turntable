// Which GitHub logins administer the instance from a web session (`instance_admin_logins`). The
// list is empty by default: the `tti_` token holder sets it, and until then no session is an
// instance administrator.
import type { Db } from "../db";
import { ambientSettings } from "../settings/ambient";
import { instanceAdminLoginsSetting } from "../settings/definitions";
import { resolveSetting, type SettingsRuntime } from "../settings/resolve";

export async function isInstanceAdminLogin(
  settings: SettingsRuntime | undefined,
  db: Db,
  login: string,
): Promise<boolean> {
  const rt = settings ?? ambientSettings();
  const logins = (await resolveSetting(rt, db, instanceAdminLoginsSetting.key)).value as string[];
  const l = login.toLowerCase();
  return logins.some((x) => x.toLowerCase() === l);
}
