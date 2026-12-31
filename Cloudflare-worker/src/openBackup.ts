// Backup without cloud administrator sign-in.
//
// The app turns the backup passphrase and group number into an access key. Each key
// has its own folder, so one phone can never see, replace or delete the backups made
// with a different passphrase. The files are already encrypted on the phone.
//
//   POST /v1/open-backups        upload
//   GET  /v1/open-backups        list
//   GET  /v1/open-backups/:id    download

type Bucket = {
  put(key: string, value: ArrayBuffer): Promise<unknown>;
  get(key: string): Promise<{ body: ReadableStream } | null>;
  list(options: { prefix: string }): Promise<{ objects: Array<{ key: string; size: number; uploaded: Date }> }>;
  delete(keys: string[]): Promise<void>;
};

const MAX_BYTES = 25 * 1024 * 1024;
const KEEP_PER_GROUP = 10;

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

export async function handleOpenBackups(
  request: Request,
  bucket: Bucket,
  url: URL,
): Promise<Response | null> {
  const match = url.pathname.match(/^\/v1\/open-backups(?:\/([0-9]{13}-[0-9a-f]{8}))?$/);
  if (!match) return null;

  const group = request.headers.get('x-group-number') ?? '';
  const accessKey = request.headers.get('x-backup-key') ?? '';
  if (!/^\d{4}$/.test(group) || !/^[0-9a-f]{64}$/.test(accessKey)) {
    return reply({ error: 'invalid_backup_request' }, 400);
  }

  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(accessKey));
  const owner = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  const prefix = `open-backups/${group}/${owner}/`;
  const id = match[1];

  if (request.method === 'POST' && !id) {
    if (Number(request.headers.get('content-length') ?? 0) > MAX_BYTES) {
      return reply({ error: 'backup_size_out_of_range' }, 413);
    }
    const body = await request.arrayBuffer();
    if (body.byteLength < 32 || body.byteLength > MAX_BYTES) {
      return reply({ error: 'backup_size_out_of_range' }, 413);
    }

    const backupId = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    await bucket.put(`${prefix}${backupId}`, body);

    // Names start with the time, so sorting puts the oldest first.
    const { objects } = await bucket.list({ prefix });
    const old = objects.map((o) => o.key).sort().slice(0, -KEEP_PER_GROUP);
    if (old.length) await bucket.delete(old);

    return reply({ ok: true, backupId, bytes: body.byteLength }, 201);
  }

  if (request.method === 'GET' && !id) {
    const { objects } = await bucket.list({ prefix });
    const backups = objects
      .map((o) => ({ backupId: o.key.slice(prefix.length), bytes: o.size, createdAt: o.uploaded.toISOString() }))
      .sort((a, b) => b.backupId.localeCompare(a.backupId));
    return reply({ backups });
  }

  if (request.method === 'GET' && id) {
    const object = await bucket.get(`${prefix}${id}`);
    if (!object) return reply({ error: 'backup_not_found' }, 404);
    return new Response(object.body, {
      headers: { 'content-type': 'application/octet-stream', 'cache-control': 'private, no-store' },
    });
  }

  return reply({ error: 'method_not_allowed' }, 405);
}
