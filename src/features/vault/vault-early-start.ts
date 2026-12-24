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
  material?: VaultUnlockMaterial | Promise<Response>;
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
 * decides nothing, and anything it cannot do is done later as before. The page
 * carries the unlock material when the server could read it along with the
 * session; without it the script asks for it.
 */
export function vaultEarlyStartScript(
  material: VaultUnlockMaterial | null,
): string {
  return `(function(){try{var k=${inlineJson(
    VAULT_RESUME_STORAGE_KEY,
  )};var m=null;try{m=sessionStorage.getItem(k)||localStorage.getItem(k)}catch(_){}if(!m)return;var s={at:Date.now()};window.__aeralythVaultEarlyStart=s;${
    material
      ? `s.material=${inlineJson(material)};`
      : 'try{s.material=fetch("/api/vault/unlock-material",{cache:"no-store",credentials:"same-origin"});s.material.catch(function(){})}catch(_){}'
  }try{var w=new Worker(${inlineJson(
    VAULT_WORKER_URL,
  )},{type:"module",name:"aeralyth-vault"});w.addEventListener("error",function(){s.workerFailed=true});s.worker=w}catch(_){}}catch(_){}})();`;
}

/** JSON that cannot end the script element it is written into. */
function inlineJson(value: unknown): string {
  return JSON.stringify(value).replaceAll("<", "\\u003c");
}

/** What a page that is about to open the dashboard has started for it. */
export type DashboardVaultStart = {
  /** Leaves the dashboard the worker and the vault to resume with it. */
  handOver(material: VaultUnlockMaterial): void;
  /** Takes back what the dashboard has not picked up. */
  discard(): void;
};

/**
 * Does for the dashboard this page is about to open what the inline script
 * does for one that loads as a document: compiles its worker now, and later
 * leaves it the unlock material, so the vault resumes as soon as the dashboard
 * renders.
 */
export function startVaultForDashboard(): DashboardVaultStart {
  const start: VaultEarlyStart = { at: Date.now() };
  try {
    const worker = new Worker(VAULT_WORKER_URL, {
      type: "module",
      name: "aeralyth-vault",
    });
    worker.addEventListener("error", () => {
      start.workerFailed = true;
    });
    start.worker = worker;
  } catch {
    // The provider starts its own worker and reports a browser without one.
  }
  return {
    handOver(material) {
      start.at = Date.now();
      start.material = material;
      window.__aeralythVaultEarlyStart = start;
    },
    discard() {
      if (window.__aeralythVaultEarlyStart === start)
        window.__aeralythVaultEarlyStart = undefined;
      start.worker?.terminate();
      start.worker = undefined;
      start.material = undefined;
    },
  };
}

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
 * The unlock material the page came with or requested early, once. Null when there is
 * none or it cannot be used; the caller then requests it as usual, which also
 * reports the failure a caller needs to see.
 */
export async function takeEarlyUnlockMaterial(): Promise<VaultUnlockMaterial | null> {
  const start = earlyStart();
  const material = start?.material;
  if (!start || !material) return null;
  start.material = undefined;
  if (Date.now() - start.at > EARLY_MATERIAL_MAX_AGE_MS) return null;
  if (!(material instanceof Promise)) return material;
  try {
    const response = await material;
    if (!response.ok) return null;
    return (await response.json()) as VaultUnlockMaterial;
  } catch {
    return null;
  }
}
