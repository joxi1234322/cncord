/*
 * Where a plugin's settings are kept. Each Cncord version has its own copy; Normal keeps the original files.
 * No imports, so that the plugin API can use it anywhere.
 */

let suffix = "";

/** Set once at startup, before any plugin reads its settings. Switching versions restarts the app. */
export function setStoreVersion(version: string) {
    suffix = version === "normal" ? "" : `@${version}`;
}

export const pluginStoreName = (id: string, version?: string) =>
    `ENDCORD_PLUGIN_${id}${version === undefined ? suffix : version === "normal" ? "" : `@${version}`}`;
