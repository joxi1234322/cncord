#pragma once

/** Lets the screen share extension reach the app without an app group they share. In the app and in the extension. */
void initBroadcastLink(void);

/** Whether the extension's signature files the link is derived from can be read from here (diagnostics screen) */
BOOL CNBroadcastLinkKeyFound(void);
