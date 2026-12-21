import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";

/**
 * The control socket can start processes as any project user, so only root may reach it:
 *   - its folder is 0700 and owned by root (project users cannot traverse it),
 *   - the socket itself is 0600 and owned by root (a connect needs write permission on the socket).
 * `expectedUid` is 0 in production; tests pass their own uid because they do not run as root.
 */
export interface SocketPermissionInput {
  socketPath: string;
  expectedUid?: number;
}

export function expectedOwnerUid(): number {
  return 0;
}

/** Problems with the socket's folder and the socket; an empty list means it is closed to everyone but the owner. */
export function checkSocketPermissions(input: SocketPermissionInput): string[] {
  const expectedUid = input.expectedUid ?? expectedOwnerUid();
  const problems: string[] = [];
  const dirPath = dirname(input.socketPath);

  if (!existsSync(dirPath)) {
    problems.push(`The socket folder ${dirPath} does not exist.`);
  } else {
    const dir = statSync(dirPath);
    if (!dir.isDirectory()) {
      problems.push(`${dirPath} is not a folder.`);
    }
    if ((dir.mode & 0o777) !== 0o700) {
      problems.push(`The socket folder ${dirPath} has mode ${(dir.mode & 0o777).toString(8)}, expected 700.`);
    }
    if (dir.uid !== expectedUid) {
      problems.push(`The socket folder ${dirPath} is owned by uid ${dir.uid}, expected ${expectedUid}.`);
    }
  }

  if (!existsSync(input.socketPath)) {
    problems.push(`The socket ${input.socketPath} does not exist.`);
  } else {
    const socket = lstatSync(input.socketPath);
    if (!socket.isSocket()) {
      problems.push(`${input.socketPath} is not a socket.`);
    }
    if ((socket.mode & 0o777) !== 0o600) {
      problems.push(`The socket ${input.socketPath} has mode ${(socket.mode & 0o777).toString(8)}, expected 600.`);
    }
    if (socket.uid !== expectedUid) {
      problems.push(`The socket ${input.socketPath} is owned by uid ${socket.uid}, expected ${expectedUid}.`);
    }
  }
  return problems;
}

/** Creates the socket folder (0700, owned by the expected owner) and removes a stale socket file. */
export function prepareSocketDir(input: SocketPermissionInput): void {
  const expectedUid = input.expectedUid ?? expectedOwnerUid();
  const dirPath = dirname(input.socketPath);
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  chmodSync(dirPath, 0o700);
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    chownSync(dirPath, expectedUid, process.getgid?.() ?? 0);
  }
  if (existsSync(input.socketPath)) {
    unlinkSync(input.socketPath);
  }
}

/** Called right after listen(): the socket is closed to everyone but its owner before the first connection. */
export function lockSocketFile(input: SocketPermissionInput): void {
  chmodSync(input.socketPath, 0o600);
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    chownSync(input.socketPath, input.expectedUid ?? expectedOwnerUid(), process.getgid?.() ?? 0);
  }
}
