// Publie le prochain post approuvé de la file. Conçu pour tourner sans personne devant.
//   node publish-next.mjs          → publie
//   node publish-next.mjs --dry    → montre ce qui partirait, sans rien envoyer
//   node publish-next.mjs --essai  → publie le prochain reel d'essai (montre aux non-abonnes seulement)
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv, ig, sleep } from "./lib.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const QP = join(ROOT, "queue.json");
const LOG = join(ROOT, "publication.log");
const dry = process.argv.includes("--dry");
// Reels d'essai : une entree "essai": true ne part que par le passage --essai,
// jamais par la publication classique, et sans attendre de jour de rendez-vous.
const modeEssai = process.argv.includes("--essai");
const say = (m) => { const l = `${new Date().toISOString()}  ${m}`; console.log(l); if (!dry) appendFileSync(LOG, l + "\n"); };

const q = JSON.parse(readFileSync(QP, "utf8"));
// Rendez-vous hebdomadaires : un post peut reclamer un jour precis
// ("lundi" pour la good news, "mercredi" pour le point info). Il attend son
// jour ; les autres publications comblent le reste de la semaine.
// Jour calcule en heure de Martinique : le runner GitHub est en UTC et bascule
// au lendemain des 20 h locales, ce qui faisait sauter les posts du jeudi soir.
const aujourdhui = new Date().toLocaleDateString("fr-FR", { weekday: "long", timeZone: "America/Martinique" });
const dispo = q.posts.filter((p) => !p.publie && p.approved && !!p.essai === modeEssai);
const next = modeEssai
  ? dispo[0]
  : dispo.find((p) => p.jourSemaine === aujourdhui) ||
    dispo.find((p) => !p.jourSemaine);

// Un seul post classique par jour : si le feed a deja eu le sien (publication
// manuelle comprise), le passage automatique s'abstient. --force passe outre.
const jourMQ = (d) => new Date(d).toLocaleDateString("fr-CA", { timeZone: "America/Martinique" });
if (!modeEssai && !process.argv.includes("--force") &&
    q.posts.some((p) => p.publie && !p.supprime && !p.essai && jourMQ(p.publie) === jourMQ(Date.now()))) {
  say("Le post classique du jour est deja en ligne : rien de plus aujourd'hui.");
  process.exit(0);
}

if (!next && modeEssai) {
  // Pas une panne : la publication classique continue. On le note, sans alerte.
  say("Essai : aucun reel d'essai approuve en file.");
  process.exit(0);
}
if (!next) {
  const bloques = dispo.filter((p) => p.jourSemaine).length;
  if (bloques) {
    // La file n'est pas vide : un post attend simplement son jour. Pas une alerte.
    say(`Rien pour ${aujourdhui} : ${bloques} post(s) attendent leur jour de rendez-vous.`);
    process.exit(0);
  }
  const attente = q.posts.filter((p) => !p.publie && !p.approved && !p.essai).length;
  say(attente
    ? `FILE VIDE — ${attente} post(s) desactive(s), aucun approuve. Le compte ne publie plus.`
    : "FILE VIDE — plus aucun contenu. Le compte ne publie plus.");
  // Sortie en echec volontaire : GitHub notifie le proprietaire du depot.
  // Un exit 0 laissait le compte muet sans que personne ne le sache.
  process.exit(1);
}
if (!next.caption?.trim()) { say(`J${next.jour} : légende vide, publication annulée.`); process.exit(1); }
// Meta refuse au-dela de 2 200 caracteres : on echoue avant l'appel API, avec le compte exact.
const MAX_CAPTION = 2200;
if (next.caption.length > MAX_CAPTION) {
  say(`J${next.jour} : légende trop longue (${next.caption.length}/${MAX_CAPTION}), publication annulée. Raccourcir dans queue.json.`);
  process.exit(1);
}

if (modeEssai && !(next.type === "reel" || /\.mp4$/i.test(next.fichier || ""))) {
  say(`Essai refuse : ${next.fichier} n'est pas un reel.`); process.exit(1);
}
say(`${modeEssai ? "Essai" : `J${next.jour}`} — ${next.fichier}${dry ? "  [simulation]" : ""}`);
if (dry) { console.log("\n" + next.caption.slice(0, 220) + "…\n"); process.exit(0); }

const env = loadEnv();
const T = env.IG_LONG_TOKEN, U = env.IG_USER_ID;
const RAW = env.MEDIA_PUBLIC_BASE_URL.replace(/\/$/, "");
// GitHub sert les .mp4 en application/octet-stream : Meta refuse.
// jsDelivr sert le meme depot en video/mp4.
const CDN = RAW.replace(
  /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/(.+)$/,
  "https://cdn.jsdelivr.net/gh/$1/$2@$3"
);
const estVideo = /\.mp4$/i.test(next.fichier);
const url = `${estVideo ? CDN : RAW}/${next.fichier}`;
const estCarrousel = next.type === "carrousel" && Array.isArray(next.fichiers);

const estReel = next.type === "reel" || /\.mp4$/i.test(next.fichier);

try {
  if (estCarrousel) {
    if (next.fichiers.length < 2 || next.fichiers.length > 10) {
      throw new Error(`Un carrousel demande entre 2 et 10 images (recu : ${next.fichiers.length})`);
    }
    const enfants = [];
    for (const f of next.fichiers) {
      const e = await ig(`${U}/media`, { image_url: `${RAW}/${f}`, is_carousel_item: "true", access_token: T }, "POST");
      enfants.push(e.id);
      await sleep(1200);
    }
    const parent = await ig(`${U}/media`, {
      media_type: "CAROUSEL", children: enfants.join(","), caption: next.caption, access_token: T,
    }, "POST");
    await sleep(3000);
    const r = await ig(`${U}/media_publish`, { creation_id: parent.id, access_token: T }, "POST");
    const p = await ig(r.id, { fields: "permalink", access_token: T }).catch(() => ({}));
    next.publie = new Date().toISOString();
    next.permalink = p.permalink || null;
    writeFileSync(QP, JSON.stringify(q, null, 2));
    say(`Publie -> ${p.permalink || r.id}`);
    process.exit(0);
  }

  // jsDelivr refuse parfois un fichier du depot ("Package size exceeded", 403)
  // et garde ce refus en cache. Purger le chemin suffit : on verifie avant Meta.
  if (estVideo) {
    let ok = false;
    for (let i = 0; i < 6 && !ok; i++) {
      const h = await fetch(url, { method: "HEAD" }).catch(() => null);
      ok = !!h && h.status === 200 && /video\/mp4/.test(h.headers.get("content-type") || "");
      if (!ok) {
        say(`CDN pas pret (${h ? h.status : "reseau"}) : purge et nouvel essai`);
        await fetch(url.replace("https://cdn.jsdelivr.net/", "https://purge.jsdelivr.net/")).catch(() => null);
        await sleep(15000);
      }
    }
    if (!ok) throw new Error(`Video inaccessible sur le CDN : ${url}`);
  }

  const params = estReel
    ? { media_type: "REELS", video_url: url, caption: next.caption, share_to_feed: "true", access_token: T }
    : { image_url: url, caption: next.caption, access_token: T };
  if (modeEssai) {
    // Reel d'essai : montre aux non-abonnes. MANUAL = on decide dans l'app de le
    // partager aux abonnes ; SS_PERFORMANCE = Instagram le partage s'il marche.
    delete params.share_to_feed;
    params.trial_params = JSON.stringify({ graduation_strategy: next.graduation || "MANUAL" });
  }
  if (next.alt) params.alt_text = next.alt;
  const c = await ig(`${U}/media`, params, "POST");

  if (estReel) {
    // Meta encode la video : il faut attendre FINISHED avant de publier.
    let etat = "";
    for (let i = 0; i < 40; i++) {
      await sleep(6000);
      const s = await ig(c.id, { fields: "status_code,status", access_token: T });
      etat = s.status_code;
      if (etat === "FINISHED") break;
      if (etat === "ERROR") throw new Error(`Encodage refuse par Meta : ${JSON.stringify(s)} (url ${url})`);
    }
    if (etat !== "FINISHED") throw new Error(`Encodage toujours en cours apres 4 min (${etat})`);
  } else {
    await sleep(3000);
  }
  const r = await ig(`${U}/media_publish`, { creation_id: c.id, access_token: T }, "POST");
  const p = await ig(r.id, { fields: "permalink", access_token: T }).catch(() => ({}));
  next.publie = new Date().toISOString();
  next.permalink = p.permalink || null;
  writeFileSync(QP, JSON.stringify(q, null, 2));
  say(`Publié → ${p.permalink || r.id}`);
  // Alerte de reserve : prevenir AVANT la panne seche, pas apres.
  const reste = q.posts.filter((x) => !x.publie && x.approved && !!x.essai === modeEssai).length;
  if (modeEssai) say(`Essais restants : ${reste}.`);
  else if (reste === 0) say("ALERTE : c'etait le dernier post approuve. Plus rien demain.");
  else if (reste <= 3) say(`ALERTE : plus que ${reste} post(s) en file. Produire du contenu.`);
  else say(`Reserve : ${reste} post(s) en file.`);
} catch (e) {
  say(`ÉCHEC J${next.jour} : ${e.message}`);
  process.exit(1);
}
