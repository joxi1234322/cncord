/*
 * Cncord, based on Endcord
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { t } from "@core/i18n";
import { findAssetId } from "@lib/api/assets";
import { callLoaderMethod } from "@lib/api/native/modules";
import { TableRow, TableRowGroup, TableSwitchRow } from "@metro/common/components";
import { useState } from "react";

interface LockState {
    /** The phone can unlock with Face ID, Touch ID or a passcode */
    available: boolean;
    enabled: boolean;
    /** Face ID, Touch ID or Passcode */
    method: string;
}

function readState(): LockState | null {
    try {
        return callLoaderMethod<LockState | null>("cncord.faceid.get") ?? null;
    } catch {
        return null; // a loader without the lock
    }
}

/** A lock for the whole app: asked when it opens, and when you come back after 30 seconds away */
export default function FaceIdLock() {
    const [state, setState] = useState<LockState | null>(readState);

    // A phone without Face ID, Touch ID or a passcode has nothing to lock with, and a build without the extras has no lock
    if (!state?.available) return null;

    const method = state.method === "Passcode" ? t("passcode") : state.method;
    return (
        <TableRowGroup title={t("Privacy")}>
            <TableSwitchRow
                label={`${t("Lock Cncord with")} ${method}`}
                subLabel={t("Asked when you open the app, and when you come back after 30 seconds away")}
                icon={<TableRow.Icon source={(findAssetId("LockIcon") ?? findAssetId("ShieldIcon") ?? findAssetId("StaffBadgeIcon"))!} />}
                value={state.enabled}
                onValueChange={(on: boolean) => {
                    try {
                        callLoaderMethod("cncord.faceid.set", on);
                    } catch {
                        return;
                    }
                    // Turning it on asks once to prove it works, so look again while that happens
                    for (const ms of [500, 2000, 5000, 9000]) setTimeout(() => setState(readState()), ms);
                }}
            />
        </TableRowGroup>
    );
}
