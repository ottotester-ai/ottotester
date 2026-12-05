/**
 * s3DeletePrefix — delete every object under one key prefix, in pages.
 *
 * Shared by the two S3 stores in this module: the run-file store
 * (one run, one workspace, one organization) and the shared-set file
 * store (one set, one organization). Both write to the same bucket,
 * and the list-then-delete loop is the same for each, so it lives
 * here once rather than copied into both.
 *
 * `select` narrows which listed keys are deleted. The trace cleanup
 * passes `isTraceArtifactKey` to drop only trace files; everything
 * else deletes the whole prefix.
 */
import { DeleteObjectsCommand, ListObjectsV2Command, type S3Client } from '@aws-sdk/client-s3'

export async function deleteS3Prefix(
  client: S3Client,
  bucket: string,
  prefix: string,
  select: (key: string) => boolean = () => true,
): Promise<void> {
  // An empty prefix would list the whole bucket. Every caller builds
  // its prefix from a validated key helper, so this only guards a
  // future caller that forgets to.
  if (!prefix) throw new Error('deleteS3Prefix requires a non-empty prefix')
  let continuationToken: string | undefined
  do {
    const listed = await client.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      }),
    )
    const keys = (listed.Contents ?? [])
      .map((o) => o.Key)
      .filter((k): k is string => typeof k === 'string')
      .filter(select)
    if (keys.length > 0) {
      // ListObjectsV2 returns <= 1000 keys per page, within
      // DeleteObjects' 1000-key cap, so one delete per page is safe.
      const result = await client.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: keys.map((Key) => ({ Key })) },
        }),
      )
      // DeleteObjects returns 200 even on partial failure — the
      // per-key faults are in an `Errors` array. Surface them so a
      // cleanup that silently left objects behind is observable.
      if (result.Errors && result.Errors.length > 0) {
        const detail = result.Errors.map(
          (e) => `${e.Key ?? '?'}: ${e.Code ?? 'Unknown'}`,
        ).join('; ')
        throw new Error(`DeleteObjects partial failure under ${prefix}: ${detail}`)
      }
    }
    continuationToken = listed.IsTruncated ? listed.NextContinuationToken : undefined
  } while (continuationToken)
}
