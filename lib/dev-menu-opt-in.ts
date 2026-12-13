/**
 * Guard for the dev menu opt-in's mount-time server read. Client-safe:
 * no React, no SQLite.
 *
 * The opt-in ("Dev menu trigger" in Settings → Developer Options) is
 * stored twice: in localStorage (`dev-menu-on`), which the chrome reads
 * synchronously, and behind `/api/dev-menu-state`, so it survives a
 * desktop relaunch on another port (a new origin, with empty
 * localStorage). `DevMenu` and `DevOptionsFeatureFlagPanel` each read the
 * server copy once when they mount and turn the opt-in on when it says
 * `enabled: true`.
 *
 * That read is a restore for a document that has made no choice of its
 * own. A reply still in flight when the user flips the switch was read
 * before the switch's POST, so applying it undid the click: the switch
 * and localStorage went back to on while the server held off.
 *
 * So the first choice this document sees supersedes the read, and both
 * readers drop a reply that arrives after it. A choice is a click on the
 * switch here, or a `storage` event for the key, which is a click in
 * another tab. It is module state on purpose:
 *
 *   - both components share it, and `DevMenu` (which has no switch of its
 *     own) need not be mounted when the click lands;
 *   - it resets with the document, which is exactly when a restore from
 *     the server is wanted again;
 *   - it is never cleared within a document, because from the first
 *     choice on localStorage is the fresher of the two copies. A read
 *     that only starts after the click can still be answered before the
 *     click's POST is.
 *
 * Pinned by `tests/e2e/dev-menu-switch.spec.ts`.
 */
let superseded = false;

/** Record a choice made in this document, or told to it by another tab. */
export function supersedeDevMenuServerRead(): void {
  superseded = true;
}

/** True once a reply to the mount-time read must not be applied. */
export function devMenuServerReadSuperseded(): boolean {
  return superseded;
}
