import type { VaultUnlockMaterial } from "@/features/vault/protocol";
import { VAULT_RESUME_STORAGE_KEY } from "@/features/vault/vault-session";
import { VAULT_WORKER_URL } from "@/generated/worker-assets";

/**
 * A remembered vault resumes with two things that each take a moment: the
 * crypto worker, which has to compile, and the unlock material, which is a
 * request. Both used to start only once the page's scripts had loaded and
 * hydrated. A small inline script in the dashboard's HTML starts them while
 * those scripts are still loading, when this browser holds a resume marker,
 * and the vault provider picks both up here.
 */
type VaultEarlyStart = {
  at: number;
  worker?: Worker;
  workerFailed?: boolean;
  material?: Promise<Response>;
};

declare global {
  interface Window {
    __aeralythVaultEarlyStart?: VaultEarlyStart;
  }
}

/** Material older than this is fetched again, as for the unlock dialog. */
const EARLY_MATERIAL_MAX_AGE_MS = 30_000;
/** A worker nobody claimed for this long is not handed out any more. */
const EARLY_WORKER_MAX_AGE_MS = 120_000;

/**
 * The inline script. It only starts work the provider would start anyway: it
 * decides nothing, and anything it cannot do is done later as before.
 */
export const VAULT_EARLY_START_SCRIPT = `(function(){try{var k=${JSON.stringify(
  VAULT_RESUME_STORAGE_KEY,
)};var m=null;try{m=sessionStorage.getItem(k)||localStorage.getItem(k)}catch(_){}if(!m)return;var s={at:Date.now()};window.__aeralythVaultEarlyStart=s;try{s.material=fetch("/api/vault/unlock-material",{cache:"no-store",credentials:"same-origin"});s.material.catch(function(){})}catch(_){}try{var w=new Worker(${JSON.stringify(
  VAULT_WORKER_URL,
)},{type:"module",name:"aeralyth-vault"});w.addEventListener("error",function(){s.workerFailed=true});s.worker=w}catch(_){}}catch(_){}})();`;

function earlyStart(): VaultEarlyStart | null {
  return typeof window === "undefined"
    ? null
    : (window.__aeralythVaultEarlyStart ?? null);
}

/**
 * The worker the inline script started, once. Null when there is none, when
 * it failed to load, or when it has waited too long to be trusted.
 */
export function takeEarlyVaultWorker(): Worker | null {
  const start = earlyStart();
  const worker = start?.worker;
  if (!start || !worker) return null;
  start.worker = undefined;
  if (start.workerFailed || Date.now() - start.at > EARLY_WORKER_MAX_AGE_MS) {
    worker.terminate();
    return null;
  }
  return worker;
}

/**
 * The unlock material the inline script requested, once. Null when there is
 * none or it cannot be used; the caller then requests it as usual, which also
 * reports the failure a caller needs to see.
 */
export async function takeEarlyUnlockMaterial(): Promise<VaultUnlockMaterial | null> {
  const start = earlyStart();
  const material = start?.material;
  if (!start || !material) return null;
  start.material = undefined;
  if (Date.now() - start.at > EARLY_MATERIAL_MAX_AGE_MS) return null;
  try {
    const response = await material;
    if (!response.ok) return null;
    return (await response.json()) as VaultUnlockMaterial;
  } catch {
    return null;
  }
}
