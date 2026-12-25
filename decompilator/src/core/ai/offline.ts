import type { ConfirmDownload } from '../toolchain/toolbox.js';
import { UserError } from '../types.js';

/**
 * The download "question" of a host that never downloads (the MCP server): instead of
 * asking, it fails with a message that says how to get the tool. The handler then
 * fails and the dispatcher tries the next one, listing this reason for each.
 */
export function refuseDownloads(): ConfirmDownload {
  return ({ downloads }) =>
    Promise.reject(
      new UserError(
        `${downloads.map((d) => `${d.name} ${d.version}`).join(' and ')} ${downloads.length === 1 ? 'is' : 'are'} not installed, and this MCP server does not download tools. ` +
          'Install it from VS Code with "Decompilator: Manage Tools" (it uses the same tool folder), or start the server with an option that points at a copy (--help lists them).',
      ),
    );
}
