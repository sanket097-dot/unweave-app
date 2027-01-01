// The phone's fixed way in. The computer's address changes, so this page looks up
// the current one and goes there. The address is signed with the secret in the
// scanned link, so nobody else can send this phone somewhere.
// Link: #<link>.<code> from the QR code, or #<link>..<device> once paired.
const NOTES = "https://ntfy.sh";
const HOST = /^[a-z0-9-]+\.trycloudflare\.com$/;
const $ = (selector) => document.querySelector(selector);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const bytes = (text) => new TextEncoder().encode(text);
const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");

function say(title, text, button, action) {
  $("h1").textContent = title;
  $("#text").textContent = text;
  document.body.classList.toggle("busy", !button);
  $("#go").hidden = !button;
  if (button) {
    $("#go").textContent = button;
    $("#go").onclick = action;
  }
}

/** The newest address the computer left, or null. */
async function find(link) {
  const topic = "unweave-" + hex(await crypto.subtle.digest("SHA-256", bytes("topic:" + link))).slice(0, 40);
  const key = await crypto.subtle.importKey("raw", bytes(link), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const reply = await fetch(`${NOTES}/${topic}/json?poll=1&since=12h`, { cache: "no-store" });
  if (!reply.ok) throw new Error("No answer");
  let best = null;
  for (const line of (await reply.text()).split("\n")) {
    try {
      const { host, at, sign } = JSON.parse(JSON.parse(line).message);
      const good = HOST.test(host) && sign === hex(await crypto.subtle.sign("HMAC", key, bytes(`${host} ${at}`)));
      if (good && (!best || Number(at) >= Number(best.at))) best = { host, at };
    } catch { /* not ours */ }
  }
  return best?.host ?? null;
}

async function answers(host) {
  try {
    const reply = await fetch(`https://${host}/phone/ping`, { cache: "no-store", signal: AbortSignal.timeout(8000) });
    return (await reply.text()) === "unweave";
  } catch {
    return false;
  }
}

function enter(host, device) {
  const form = document.createElement("form");
  form.method = "POST";
  form.action = `https://${host}/phone/enter`;
  const field = Object.assign(document.createElement("input"), { type: "hidden", name: "device", value: device });
  form.append(field);
  document.body.append(form);
  form.submit();
}

const keep = (link, device) => {
  history.replaceState(null, "", `#${link}..${device}`); // so a home screen icon carries it too
  try { localStorage.setItem("phone", `${link}..${device}`); } catch { /* the address still has it */ }
};

async function connect() {
  let saved = "";
  try { saved = localStorage.getItem("phone") || ""; } catch { /* private window */ }
  const here = location.hash.slice(1);
  if (here === "removed") {
    try { localStorage.removeItem("phone"); } catch { /* nothing saved */ }
    return say("This phone isn't connected", "It was removed, or another phone took its place. On your computer, open Unweave, press Phone, and scan the code.", "Try again", () => location.reload());
  }
  let [link, code, device] = (here || saved).split(".");
  if (!link) return say("Scan the code first", "On your computer, open Unweave and press Phone. Then scan the code it shows with this phone's camera.", "Try again", () => location.reload());

  say("Finding your computer", "This takes a few seconds.");
  let host = null;
  let online = true;
  for (let tries = 0; tries < 12; tries++) {
    try {
      host = await find(link);
      online = true;
      if (host && (await answers(host))) break;
    } catch {
      online = false;
    }
    host = null;
    if (tries === 3) $("#text").textContent = "Still looking. Is Unweave open on it?";
    await wait(2500);
  }
  if (!host) {
    return online
      ? say("Your computer isn't answering", "Check that it's on and connected to the internet, that Unweave is open, and that Phone is turned on there.", "Try again", connect)
      : say("No connection", "This phone can't reach the internet right now.", "Try again", connect);
  }
  if (device) {
    keep(link, device);
    return enter(host, device);
  }

  // First time. The same key is reused if this step is repeated.
  const mine = (() => { try { return sessionStorage.getItem(link); } catch { return null; } })() || hex(crypto.getRandomValues(new Uint8Array(20)));
  try { sessionStorage.setItem(link, mine); } catch { /* fine without */ }
  let reply;
  try {
    reply = await fetch(`https://${host}/phone/pair`, { method: "POST", body: new URLSearchParams({ code, device: mine }) });
  } catch {
    return say("The connection dropped", "Nothing is lost.", "Try again", connect);
  }
  if (!reply.ok) return say("Another phone is connected", "Unweave works with one phone. To use this one, press Phone on your computer, choose Remove phone, and scan the new code.", "Try again", connect);
  keep(link, mine);
  say("You're in", "Keep a way back: add this page to your home screen now, from your browser's share or menu button. Then it opens with one tap, from anywhere.", "Open Unweave", () => {
    say("Opening", "");
    enter(host, mine);
  });
}

connect();
addEventListener("pageshow", (event) => event.persisted && connect());
addEventListener("hashchange", connect);
