/*
 * Where a plugin's settings are kept. Each Cncord version has its own copy; Normal keeps the original files.
 * No imports, so that the plugin API can use it anywhere.
 *
 * Only built-in plugins go through here today (plugins/api.ts). Repository plugins name their
 * storage in lib/addons/plugins/api.ts (plugins/storage/<id>.json) and Vendetta plugins in
 * core/vendetta/plugins.ts (a store named by the plugin's link): both are shared between versions
 * until those files name their stores with the suffix below. The suffix is safe in both places:
 * "@v1" holds no character either storage path rejects or rewrites.
 */

let suffix = "";

/** Set once at startup, before any plugin reads its settings. Switching versions restarts the app. */
export function setStoreVersion(version: string) {
    suffix = version === "normal" ? "" : `@${version}`;
}

/** The suffix a version's stores carry: "" for Normal (the original files), "@v1" and so on */
export const storeVersionSuffix = (version?: string) =>
    version === undefined ? suffix : version === "normal" ? "" : `@${version}`;

export const pluginStoreName = (id: string, version?: string) =>
    `ENDCORD_PLUGIN_${id}${storeVersionSuffix(version)}`;
