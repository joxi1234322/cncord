import { Strings, t } from "@core/i18n";
import {
    acknowledgePermissions,
    checkEnable,
    clearQuarantine,
    ensurePluginMetaLoaded,
    hasAcknowledgedPermissions,
    metaOf,
    type PluginPermission,
    pluginMetaLoaded,
} from "@core/pluginMeta";
import { showConfirmationAlert } from "@core/vendetta/alerts";
import { currentVersion } from "@core/versions";
import { isPluginEnabled, pluginSettings, registeredPlugins } from "@lib/addons/plugins";
import { BAN_RISK_LEAD, banRiskOf } from "@plugins/banRisk";

// The health record (quarantine, permissions already shown) is read when the plugin list opens, so a switch
// usually decides at once instead of snapping back while it loads
void ensurePluginMetaLoaded();

const PERMISSION_LABELS: Record<PluginPermission, () => string> = {
    "account-actions": () => t("act on your account, where Discord and other people can see it"),
    "message-send": () => t("send, edit or delete messages as you"),
    "network": () => t("talk to servers other than Discord's"),
    "storage": () => t("keep its own record on this device"),
    "ui-patch": () => t("rewrite Discord's screens"),
};

const nameOf = (id: string) => registeredPlugins.get(id)?.display?.name ?? id;

/**
 * Turns a plugin on, asking first when there is something to know (core/pluginMeta.ts, plugins/banRisk.ts):
 * Discord can suspend the account for what it does, it acts on the account and its permissions have not been
 * shown yet, it fights a plugin that is already on, one it needs is off, or it was quarantined for breaking
 * Discord. Two plugins that cannot be on together, and one that does not work in this Cncord version, are not
 * turned on at all. Every switch and button that turns a plugin on goes through here.
 */
export function turnOnAfterBanRisk(name: string, turnOn: () => void, id?: string, endcord = true) {
    if (id && !pluginMetaLoaded()) {
        void ensurePluginMetaLoaded().then(() => turnOnAfterBanRisk(name, turnOn, id, endcord));
        return;
    }

    const risk = banRiskOf({ name, endcord });
    const lines: string[] = [];
    if (risk) lines.push(`${t(BAN_RISK_LEAD)} ${t(risk)}`);

    let quarantined = false;
    if (id) {
        const enabledIds = Object.keys(pluginSettings).filter(other => other !== id && isPluginEnabled(other));
        const acknowledged = hasAcknowledgedPermissions(id);
        const { blockers, warnings } = checkEnable(id, enabledIds, currentVersion(), { acknowledged });

        // Quarantine is a blocker the owner can lift by choosing to retry; the rest cannot be lifted here
        const hard = blockers.filter(b => b.kind !== "quarantined");
        quarantined = blockers.some(b => b.kind === "quarantined");
        if (hard.length) {
            const why = hard.map(b => b.kind === "conflict" && b.otherId
                ? t("{name} and {other} cannot be on together.", { name, other: nameOf(b.otherId) })
                    + (b.reason ? ` ${t(b.reason)}` : "")
                : t("{name} does not work in this version of Cncord.", { name }));
            showConfirmationAlert({
                title: t("{name} can't be turned on", { name }),
                content: why.join("\n\n"),
                confirmText: t("OK"),
                onConfirm: () => { },
            });
            return;
        }

        if (quarantined) {
            lines.push(t("{name} kept breaking Discord, so Endcord kept it off. Turning it on again retries it; if Discord breaks again, safe mode will name it.", { name }));
        }
        for (const warning of warnings) {
            if (warning.kind === "permission" && warning.permissions?.length) {
                const can = warning.permissions.map(p => PERMISSION_LABELS[p]()).join(", ");
                lines.push(t("{name} can {permissions}.", { name, permissions: can })
                    + (warning.reason ? ` ${t(warning.reason)}` : ""));
            } else if (warning.kind === "conflict" && warning.otherId) {
                lines.push(t("{name} and {other} fight over the same thing.", { name, other: nameOf(warning.otherId) })
                    + (warning.reason ? ` ${t(warning.reason)}` : ""));
            } else if (warning.kind === "missing-dependency" && warning.otherId) {
                lines.push(t("{name} needs {other}, which is off.", { name, other: nameOf(warning.otherId) }));
            }
        }
        // One that only talks to a server or keeps a record still says so once, the first time it is turned on
        const meta = metaOf(id);
        if (!lines.length && !acknowledged && meta.note && meta.permissions?.length) {
            lines.push(t(meta.note));
        }
    }

    if (!lines.length) {
        turnOn();
        return;
    }
    showConfirmationAlert({
        title: t("Turn on {name}?", { name }),
        content: lines.join("\n\n"),
        confirmText: t("Turn it on"),
        confirmColor: risk || quarantined ? "red" : undefined,
        cancelText: Strings.CANCEL,
        onConfirm: () => {
            if (id) {
                acknowledgePermissions(id);
                if (quarantined) clearQuarantine(id);
            }
            turnOn();
        },
    });
}
