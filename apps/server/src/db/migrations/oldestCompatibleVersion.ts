/**
 * The oldest release that can still read this database after this
 * release's startup data updates have run.
 *
 * The update helper reads it from the image before an update. When the
 * running release is older than this, the update cannot be undone by
 * starting the old version again, so the helper stops and asks for a
 * backup first.
 *
 * Move it forward in the same change as any startup data update that
 * drops or rewrites stored data: a dropped collection, a removed field, a
 * changed value format. Set it to the release that will ship that update,
 * because only that release and later ones understand the new shape.
 * Additive updates, such as a new optional field or a backfill, leave it
 * alone.
 *
 * Exactly `vX.Y.Z`. A test checks the format.
 */
export const OLDEST_COMPATIBLE_VERSION = 'v1.1.45'
