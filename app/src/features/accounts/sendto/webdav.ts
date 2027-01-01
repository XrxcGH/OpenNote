// WebDAV: a server the person gave an address, a user name, and a password for (Nextcloud, ownCloud, a NAS, and the
// like). Folders are listed with PROPFIND, and a file is sent with PUT. A name that is taken is not overwritten: it is
// looked up first, the request says "only if nothing is there", and the file goes under a new name when it is taken.
// Updating the copy overwrites on purpose. The address is the server's own, and the user and password are the host's.
import { ConnectorHttpError } from '../../connectors';
import type { ConnectorsClient } from '../../connectors';
import type { AccountsHost } from '../host';
import { schoolAddress } from '../lms/canvas';
import type { Destination, LocalFile, RemoteFolder, RemoteState, Sent } from './types';

// checks-disable-next-line length: one line of WebDAV XML, as it is sent
const STATE = `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/><d:getlastmodified/></d:prop></d:propfind>`;
const PROPFIND = `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>`;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Text from an XML answer, with its character references read. */
const fromXml = (text: string): string =>
  text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (whole, hex?: string, code?: string, name?: string) => {
    if (name) return ENTITIES[name] ?? whole;
    const point = hex ? parseInt(hex, 16) : Number(code);
    return point < 0x110000 ? String.fromCodePoint(point) : whole;
  });

/** A path without its escapes. One that is not escaped properly is taken as it is. */
function decoded(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** The folders named in a PROPFIND answer for a folder (its path, without escapes), without the folder itself. */
export function foldersIn(xml: string, here: string): RemoteFolder[] {
  const found: RemoteFolder[] = [];
  const base = here.replace(/\/+$/, '');
  for (const part of xml.split(/<(?:\w+:)?response[\s>]/i).slice(1)) {
    const href = /<(?:\w+:)?href>([^<]*)<\/(?:\w+:)?href>/i.exec(part)?.[1];
    if (!href || !/<(?:\w+:)?collection\b/i.test(part)) continue;
    let path = fromXml(href.trim());
    try {
      path = decodeURIComponent(new URL(path, 'https://example.invalid').pathname);
    } catch {
      continue;
    }
    path = path.replace(/\/+$/, '');
    if (path === base || path === '') continue;
    const name = path.slice(path.lastIndexOf('/') + 1);
    if (name) found.push({ id: path, name });
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

export function webdavDestination(deps: { client: ConnectorsClient; host: AccountsHost }): Destination {
  const { client, host } = deps;

  /** The part of the server's address before the folders: its path, without escapes, which a folder's path includes. */
  async function root(): Promise<{ origin: string; path: string }> {
    const url = new URL(await schoolAddress(client, 'webdav'));
    return { origin: url.origin, path: decoded(url.pathname).replace(/\/+$/, '') };
  }

  const encoded = (path: string): string => path.split('/').map(encodeURIComponent).join('/');

  async function put(path: string, local: LocalFile, replace: boolean): Promise<Reply> {
    const { origin } = await root();
    return host.upload(
      'webdav',
      ['webdavFiles'],
      { method: 'PUT', url: `${origin}${encoded(path)}`, ...(replace ? {} : { headers: { 'If-None-Match': '*' } }) },
      [{ kind: 'file', file: local.file }],
      local.mime,
    );
  }

  type Reply = Awaited<ReturnType<AccountsHost['upload']>>;

  async function sent(path: string): Promise<Sent> {
    const { origin } = await root();
    // The file is there whatever the answer to this is, so a failure only leaves the version out.
    const state = await stateOf(path).catch(() => null);
    return {
      id: path,
      name: path.slice(path.lastIndexOf('/') + 1),
      link: `${origin}${encoded(path)}`,
      version: state?.version,
    };
  }

  /** What is at the path now, or null when nothing is. */
  async function stateOf(path: string): Promise<RemoteState | null> {
    const { origin } = await root();
    const answer = await client.request('webdav', ['webdavFiles'], {
      method: 'PROPFIND',
      url: `${origin}${encoded(path)}`,
      headers: { Depth: '0' },
      contentType: 'application/xml',
      body: STATE,
    });
    if (answer.status === 404) return null;
    if (answer.status < 200 || answer.status >= 300) throw new ConnectorHttpError(answer.status, answer.body);
    const text = (name: string) => new RegExp(`<(?:\\w+:)?${name}[^>]*>([^<]+)<`, 'i').exec(answer.body)?.[1]?.trim();
    const modified = text('getlastmodified');
    return { version: text('getetag') ?? modified, modified };
  }

  return {
    service: 'webdav',
    async folders(parent) {
      const { origin, path } = await root();
      const here = parent ?? `${path}/`;
      const answer = await client.request('webdav', ['webdavFiles'], {
        method: 'PROPFIND',
        url: `${origin}${encoded(here.endsWith('/') ? here : `${here}/`)}`,
        headers: { Depth: '1' },
        contentType: 'application/xml',
        body: PROPFIND,
      });
      if (answer.status < 200 || answer.status >= 300) throw new ConnectorHttpError(answer.status, answer.body);
      return foldersIn(answer.body, here);
    },
    async send(local, folder) {
      const { path } = await root();
      const dir = (folder ?? path).replace(/\/+$/, '');
      const dot = local.name.lastIndexOf('.');
      const stem = dot > 0 ? local.name.slice(0, dot) : local.name;
      const extension = dot > 0 ? local.name.slice(dot) : '';
      for (let copy = 0; copy <= 9; copy += 1) {
        const name = copy === 0 ? local.name : `${stem} (${copy})${extension}`;
        // Many servers ignore "only if nothing is there", so the name is looked up first. One that can't say is asked
        // by the request alone.
        const taken = await stateOf(`${dir}/${name}`).catch(() => null);
        if (taken) continue;
        const answer = await put(`${dir}/${name}`, local, false);
        // 412 is "something is there already", and some servers say 409 or 405 for the same thing.
        if ([412, 409, 405].includes(answer.status)) continue;
        if (answer.status < 200 || answer.status >= 300) throw new ConnectorHttpError(answer.status, answer.body);
        return sent(`${dir}/${name}`);
      }
      throw new ConnectorHttpError(409, JSON.stringify({ message: 'The name is taken.' }));
    },
    async replace(local, remote) {
      const answer = await put(remote, local, true);
      if (answer.status < 200 || answer.status >= 300) throw new ConnectorHttpError(answer.status, answer.body);
      return sent(remote);
    },
    stateOf,
  };
}
