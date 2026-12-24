import {
  SHARE_LINK_ACCESS_HEADER,
  SHARE_LINK_ACCESS_INFO_PREFIX,
  SHARE_LINK_ACCESS_SALT,
  SHARE_LINK_PATH_PREFIX,
} from "@/features/vault/share-link-key";
import { VAULT_WORKER_URL } from "@/generated/worker-assets";

/**
 * A visitor's first page needs the crypto worker, which has to compile, and
 * the shared item, which is a request. Both used to wait for the page's
 * scripts to load and hydrate. This small inline script starts them while
 * those are still loading, and the viewer picks both up.
 *
 * It repeats the access token derivation of share-link-key.ts, which cannot be
 * loaded any sooner; a test holds the two together. The link key itself stays
 * in the address and is not kept here. Who the link says made the item is
 * checked by the viewer.
 */
type LinkEarlyStart = { shareId: string; root: Promise<Response> };

declare global {
  interface Window {
    __aeralythLinkEarlyStart?: LinkEarlyStart;
  }
}

const json = JSON.stringify;

export const SHARE_LINK_EARLY_START_SCRIPT = `(function(){try{var s={at:Date.now()};window.__aeralythVaultEarlyStart=s;try{var w=new Worker(${json(
  VAULT_WORKER_URL,
)},{type:"module",name:"aeralyth-vault"});w.addEventListener("error",function(){s.workerFailed=true});s.worker=w}catch(_){}var p=${json(
  SHARE_LINK_PATH_PREFIX,
)},id=location.pathname.slice(p.length),k=/^#([A-Za-z0-9_-]{43})(?:\\.[A-Za-z0-9_-]{22})?$/.exec(location.hash);if(location.pathname.indexOf(p)!==0||!/^shr_[A-Za-z0-9_-]{4,92}$/.test(id)||!k)return;var e=new TextEncoder,b=Uint8Array.from(atob(k[1].replace(/-/g,"+").replace(/_/g,"/")+"="),function(c){return c.charCodeAt(0)});var r=crypto.subtle.importKey("raw",b,"HKDF",false,["deriveBits"]).then(function(h){b.fill(0);return crypto.subtle.deriveBits({name:"HKDF",hash:"SHA-256",salt:e.encode(${json(
  SHARE_LINK_ACCESS_SALT,
)}),info:e.encode(${json(
  SHARE_LINK_ACCESS_INFO_PREFIX,
)}+id)},h,256)}).then(function(t){return fetch("/api/vault-links/"+encodeURIComponent(id),{cache:"no-store",credentials:"same-origin",headers:{${json(
  SHARE_LINK_ACCESS_HEADER,
)}:btoa(String.fromCharCode.apply(null,new Uint8Array(t))).replace(/\\+/g,"-").replace(/\\//g,"_").replace(/=+$/,"")}})});r.catch(function(){});window.__aeralythLinkEarlyStart={shareId:id,root:r}}catch(_){}})();`;

/**
 * The response to the item request the inline script made, once. Null when it
 * made none for this link or could not reach the server; the viewer then asks
 * itself.
 */
export async function takeEarlyLinkRoot(
  shareId: string,
): Promise<Response | null> {
  if (typeof window === "undefined") return null;
  const start = window.__aeralythLinkEarlyStart;
  if (!start || start.shareId !== shareId) return null;
  window.__aeralythLinkEarlyStart = undefined;
  return await start.root.catch(() => null);
}
