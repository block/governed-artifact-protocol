import { mkdir, open, readFile, rename, rmdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { localWorkspacePath, seedPath as demoSeedPath } from '../../gap/workspace.js';
import type { Actor, CmsWorkspace, ProfilePin } from './domain.js';

export const applicationId = 'cms';
const seedPath = demoSeedPath(applicationId);
export function workspacePath(root?: string): string { return localWorkspacePath(applicationId, root); }

// All CMS records share a file. Hold its lock from the first read through the
// atomic rename, including when two commands affect different articles.
async function withWorkspaceLock<T>(root: string | undefined, run: () => Promise<T>): Promise<T> {
  const lock = `${workspacePath(root)}.cms-lock`;
  await mkdir(dirname(lock), { recursive: true });
  const deadline = performance.now() + 5000;
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (performance.now() >= deadline) throw new Error(`CMS workspace busy, retry later: ${lock}`);
      await delay(10);
    }
  }
  try {
    return await run();
  } finally {
    await rmdir(lock);
  }
}

function isCmsWorkspace(value: Record<string, unknown>): value is unknown & CmsWorkspace {
  return value.workspaceFormat === 'local-reference-v1' && value.application === 'cms' &&
    Array.isArray(value.profileProposals) && Array.isArray(value.profileRatificationAuthorities) && Array.isArray(value.profiles) &&
    Array.isArray(value.releaseAuthorityPolicies) && Array.isArray(value.releaseApprovalAuthorities) && Array.isArray(value.artifacts) &&
    Array.isArray(value.approvals) && Array.isArray(value.authorizations) && Array.isArray(value.releases) && Array.isArray(value.rejections);
}

async function snapshot(root?: string) {
  let current: Record<string, unknown> | undefined;
  try {
    current = await readWorkspace(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const workspace = await migrateWorkspace(current ?? structuredClone(await seed()));
  if (!isCmsWorkspace(workspace)) throw new Error('workspace does not match the GAP CMS format');
  return { workspace, needsWrite: workspace !== current };
}

export async function loadCmsWorkspace(root?: string): Promise<CmsWorkspace> {
  const initial = await snapshot(root);
  if (!initial.needsWrite) return initial.workspace;

  // A writer may have initialized or migrated the file since our first read.
  return withWorkspaceLock(root, async () => {
    const { workspace, needsWrite } = await snapshot(root);
    if (needsWrite) await writeWorkspace(workspace, root);
    return workspace;
  });
}

export async function initializeWorkspace(root?: string): Promise<string> {
  await loadCmsWorkspace(root);
  return workspacePath(root);
}

export async function updateWorkspace<T>(root: string | undefined, change: (workspace: CmsWorkspace) => T): Promise<T> {
  return withWorkspaceLock(root, async () => {
    const { workspace } = await snapshot(root);
    const result = await change(workspace);
    await writeWorkspace(workspace, root);
    return result;
  });
}

export async function resetWorkspace(root?: string): Promise<string> {
  return withWorkspaceLock(root, async () => {
    await writeWorkspace(await seed(), root);
    return workspacePath(root);
  });
}

async function migrateWorkspace(value: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (value.workspaceFormat !== 'local-reference-v1' || value.application !== 'cms') return value;
  let changed = false; const next = { ...value };
  const ensure = async (key: string) => {
    if (next[key] === undefined) { next[key] = structuredClone((await seed())[key]); changed = true; }
    else if (!Array.isArray(next[key])) throw new Error(`workspace ${key} must be an array`);
  };
  await ensure('profileProposals'); await ensure('profileRatificationAuthorities');
  await ensure('releaseApprovalAuthorities'); await ensure('approvals'); await ensure('rejections');
  const proposals = next.profileProposals as unknown[];
  for (const seededProposal of (await seed()).profileProposals as any[]) {
    if (!proposals.some((proposal: any) => proposal?.profileId === seededProposal.profileId && proposal?.revision === seededProposal.revision)) {
      next.profileProposals = [...(next.profileProposals as unknown[]), structuredClone(seededProposal)]; changed = true;
    }
  }
  if (next.releaseAuthorityPolicies === undefined) {
    if (!Array.isArray(next.profiles)) throw new Error('workspace profiles must be an array');
    next.releaseAuthorityPolicies = next.profiles.flatMap((profile: any) => {
      const pin: ProfilePin = { profileId: profile.profileId, revision: profile.revision, digest: profile.digest };
      const policies: Array<{ profile: ProfilePin; authority: Actor; audiences: string[] }> = [
        { profile: pin, authority: { actorId: '*', actorKind: 'human' }, audiences: ['public', 'members', 'internal'] },
        { profile: pin, authority: { actorId: 'agent:local-publisher', actorKind: 'agent' }, audiences: ['public', 'members', 'internal'] },
      ]; return policies;
    }); changed = true;
  } else if (!Array.isArray(next.releaseAuthorityPolicies)) throw new Error('workspace releaseAuthorityPolicies must be an array');
  return changed ? next : value;
}
let seedCache: Promise<Record<string, unknown>> | undefined;
function seed() { return seedCache ??= readFile(seedPath, 'utf8').then((text) => JSON.parse(text) as Record<string, unknown>); }
export async function readWorkspace(root?: string): Promise<Record<string, unknown>> { const destination = workspacePath(root); const parsed = JSON.parse(await readFile(destination, 'utf8')) as unknown; if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error(`workspace must contain one JSON object: ${destination}`); return parsed as Record<string, unknown>; }
export async function writeWorkspace(value: Record<string, unknown>, root?: string): Promise<void> {
  const destination = workspacePath(root); await mkdir(dirname(destination), { recursive: true }); const temporary = `${destination}.tmp-${process.pid}-${crypto.randomUUID()}`; const handle = await open(temporary, 'wx', 0o600);
  try { await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8'); await handle.sync(); } finally { await handle.close(); }
  await rename(temporary, destination);
}
