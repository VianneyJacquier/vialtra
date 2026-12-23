'use strict';
// Sur téléphone, chaque cellule des tableaux .stack reçoit le nom de sa colonne
new MutationObserver(() => { for (const c of document.querySelectorAll('.stack td:not([data-l])')) { let i = 0, p = c; while ((p = p.previousElementSibling)) i += p.colSpan; c.dataset.l = c.closest('table').rows[0].cells[i]?.textContent || ''; } }).observe(document, { childList: true, subtree: true });
const VERSION = '4.17';

/* ===== Moteur de calcul : réglé par le profil de chaque personne ===== */
const Moteur = (() => {
  const PROFILS = {
    froid:   { nom: 'froid',   mlH: 400,  naH: 600 },
    tempere: { nom: 'tempéré', mlH: 650,  naH: 1200 },
    chaud:   { nom: 'chaud',   mlH: 1000, naH: 1500 }
  };
  const CONST = { bidonL: 0.95, nomSale: 'bidon', mgParPastille: 750, glucidesH: 60, nomPastille: 'pastilles' };
  function regler(p) {
    CONST.glucidesH = +p.glu || CONST.glucidesH;
    CONST.mgParPastille = +p.mgp || CONST.mgParPastille;
    const sale = (p.contenants || []).find(x => (x.contenu || (x.sel ? 'elec' : 'plate')) === 'elec' && +x.ml > 0);
    CONST.bidonL = sale ? +sale.ml / 1000 : 0.95; CONST.nomSale = sale ? (sale.nom || 'bidon').toLowerCase() : 'bidon';
    CONST.nomPastille = (p.nomp || '').trim() || 'pastilles';
  }
  const capacite = liste => liste.reduce((t, x) => t + (+x.ml || 0) * (+x.n || 0), 0) / 1000;
  function besoins({ km, vitesse, profil, pastillesParBidon, gParPiece, sud }) {
    const p = sud || PROFILS[profil], h = km / vitesse;
    const eauL = h * p.mlH / 1000;
    const pastilles = Math.ceil(h * p.naH / CONST.mgParPastille);
    const bidonsSales = Math.ceil(pastilles / pastillesParBidon);
    const pieces = Math.ceil(h * CONST.glucidesH / gParPiece);
    return { h, eauL, pastilles, bidonsSales, eauSaleeL: pastilles / pastillesParBidon * CONST.bidonL, pieces };
  }
  function troncons(totalKm, ravitos) {
    const pts = [0, ...ravitos.filter(k => k > 0 && k < totalKm).sort((a, b) => a - b), totalKm];
    return pts.slice(1).map((b, i) => ({ de: pts.at(i), a: b, km: b - pts.at(i) }));
  }
  function lireGpx(texte) {
    const doc = new DOMParser().parseFromString(texte, 'application/xml');
    const coords = el => ({ lat: +el.getAttribute('lat'), lon: +el.getAttribute('lon'), ele: el.querySelector('ele') ? +el.querySelector('ele').textContent : NaN });
    let trace = [...doc.querySelectorAll('trkpt')].map(coords);
    if (!trace.length) trace = [...doc.querySelectorAll('rtept')].map(coords);
    if (trace.length < 2) throw new Error('aucune trace trouvée dans ce fichier.');
    const cum = [0];
    for (let i = 1; i < trace.length; i++) cum.push(cum.at(-1) + dist(trace.at(i - 1), trace.at(i)));
    const wpts = [...doc.querySelectorAll('wpt')].map(el => {
      const w = coords(el);
      let best = 0, bd = Infinity;
      trace.forEach((t, i) => { const d = dist(w, t); if (d < bd) { bd = d; best = i; } });
      return { nom: el.querySelector('name')?.textContent?.trim() || 'Pause', km: cum.at(best), ecartKm: bd };
    }).filter(w => w.ecartKm < 2).sort((a, b) => a.km - b.km);
    // D+ avec un seuil de 5 m, pour ne pas compter le bruit de l'altitude GPS
    let dp = 0, ref = NaN; const dpc = trace.map(t => { if (Number.isFinite(t.ele)) { if (!Number.isFinite(ref) || t.ele < ref - 5) ref = t.ele; else if (t.ele > ref + 5) { dp += t.ele - ref; ref = t.ele; } } return dp; });
    let dm = 0, refm = NaN; const dmc = trace.map(t => { if (Number.isFinite(t.ele)) { if (!Number.isFinite(refm) || t.ele > refm + 5) refm = t.ele; else if (t.ele < refm - 5) { dm += refm - t.ele; refm = t.ele; } } return dm; });
    // temps de roulage réel si le fichier est horodaté (sortie enregistrée) : on ignore les pauses (< 3 km/h ou trous > 10 min)
    const ts = [...doc.querySelectorAll('trkpt')].map(el => Date.parse(el.querySelector('time')?.textContent || ''));
    let mouvH = 0; if (ts.length === trace.length && ts.every(Number.isFinite)) for (let i = 1; i < ts.length; i++) { const dh = (ts[i] - ts[i - 1]) / 3600e3, dk = cum[i] - cum[i - 1]; if (dh > 0 && dh < 1 / 6 && dk / dh > 3) mouvH += dh; }
    // échantillon tous les ~1 km : [lat, lon, km, D+ cumulé]
    const pts = []; let last = -Infinity;
    trace.forEach((t, i) => { if (cum[i] - last >= 1 || i === trace.length - 1) { pts.push([+t.lat.toFixed(5), +t.lon.toFixed(5), +cum[i].toFixed(2), Math.round(dpc[i]), Math.round(dmc[i])]); last = cum[i]; } });
    return { totalKm: cum.at(-1), ligne: simplifier(trace, cum), ravitos: wpts, dplus: Math.round(dp), dmoins: Math.round(dm), mouvH, pts, avecAlt: trace.some(t => Number.isFinite(t.ele)) };
  }
  // Trace simplifiée à 40 m près (Douglas-Peucker) : [lat, lon, km]. Sert à chercher les lieux au bord de la vraie route, virages compris.
  function simplifier(T, cum, tol = 0.04) {
    const garde = new Uint8Array(T.length); garde[0] = garde[T.length - 1] = 1;
    const pile = []; for (let a = 0; a < T.length - 1; a += 2000) { const b = Math.min(T.length - 1, a + 2000); garde[a] = garde[b] = 1; pile.push([a, b]); }
    while (pile.length) {
      const [a, b] = pile.pop(); let m = -1, dm = tol;
      for (let i = a + 1; i < b; i++) { const d = distSegment(T[i], T[a], T[b]).d; if (d > dm) { dm = d; m = i; } }
      if (m > 0) { garde[m] = 1; pile.push([a, m], [m, b]); }
    }
    return T.flatMap((t, i) => garde[i] ? [[+t.lat.toFixed(5), +t.lon.toFixed(5), +cum[i].toFixed(2)]] : []);
  }
  // Distance (km) d'un point à un segment, et position f (0 à 1) du point le plus proche sur ce segment
  function distSegment(p, a, b) {
    const r = Math.PI / 180, c = Math.cos(p.lat * r), k = 6371 * r, ax = (a.lon - p.lon) * c * k, ay = (a.lat - p.lat) * k, dx = (b.lon - a.lon) * c * k, dy = (b.lat - a.lat) * k;
    const l2 = dx * dx + dy * dy, f = l2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0;
    return { d: Math.hypot(ax + f * dx, ay + f * dy), f };
  }
  function dist(a, b) {
    const R = 6371, r = Math.PI / 180;
    const dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
    const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(x));
  }
  return { PROFILS, CONST, regler, capacite, besoins, troncons, lireGpx, dist, distSegment };
})();

/* ===== Valeurs de départ ===== */
// contenu : plate (eau plate), elec (pastilles d'électrolytes, sodium compté), energ (boisson énergétique : g de glucides par contenant plein)
const CONTENUS = { plate: 'Eau plate', elec: 'Pastilles (électrolytes)', energ: 'Boisson énergétique' };
const nbPast = n => n % 1 ? (n > 1 ? Math.floor(n) : '') + '½' : String(n); // demi-pastilles : ½, 1½
const typeCt = x => x.contenu || (x.sel ? 'elec' : 'plate');
const CONTENANTS_DEFAUT = [{ id: 'c1', nom: 'Bidon', ml: 950, n: 2, sel: true }, { id: 'c2', nom: 'Poche à eau', ml: 2000, n: 1, sel: false }];
const PROFIL_DEFAUT = { pmax: 20, caftype: 'gel100', prenom: '', transp: 'moyen', selv: 'parfois', pcy: '', pvel: '', typev: 'gravel', pneu: '', jint: 25, diam: 622, jante: 'crochet', carc: 'standard', glu: 60, mgp: 750, nomp: '', pb: 2, gp: 30, fermnuit: 'oui', cafnom: '', cafmg: 100, cafdebut: 6, cafint: 4, cafmax: 400, cafhab: 'non', lum_av: '', lum_ar: '', lum_fr: '', mind: 5, fat: 5, arrc: 15, arre: 5, sieste: 20 };

// Modèle de checklist ultra-vélo. o = oui, p = optionnel, n = non ; [catégorie, élément, entraînement, course, conditions]
// Conditions (au moins une doit être vraie) : froid, tempere, chaud, nuit, long (plus de 8 h). Sans condition : toujours.
// les id gardent l'ancien nom de catégorie, pour ne pas perdre les cases cochées
const ANCIEN_NOM = { 'Vêtements en sac': 'Couches d’appoint' };
// éléments déplacés ou renommés : on garde leur id d'origine
const ANCIEN_ITEM = { 'Gilet réfléchissant (obligatoire la nuit hors agglomération)': 'Sécurité et papiers-Gilet ou bandes réfléchissantes' };
// Électronique juste après Pièces et entretien (2.7)
/* 3.50 : plus de choix Entraînement / Course. La durée et les conditions décident :
   un élément « course seulement » sans condition devient « si plus de 8 h » ; ceux propres aux épreuves passent en optionnel.
   Le champ course reste la source ; entr est gardé égal pour les anciennes sauvegardes. */
const ITEM_EPREUVE = ['Numéro d’urgence de l’organisation', 'Gobelet réutilisable (souvent obligatoire en course)'];
function unMode(it) {
  if (it.entr === it.course) return it;
  const x = { ...it };
  if (ITEM_EPREUVE.includes(x.nom)) x.course = 'p';
  else if (!x.quand?.length && x.course === 'o') x.quand = ['long'];
  x.entr = x.course; return x;
}
function remonteElec(l) {
  const el = l.filter(i => i.cat === 'Électronique'), reste = l.filter(i => i.cat !== 'Électronique');
  const k = reste.map(i => i.cat).lastIndexOf('Pièces et entretien');
  if (!el.length || k < 0) return l;
  reste.splice(k + 1, 0, ...el); return reste;
}
/* Éléments propres au vélo ou à la marche/course (le reste sert partout). Calculé depuis le modèle, donc valable aussi pour les listes déjà créées. */
const VELO_NOMS = ['Cuissard (meilleure peau de chamois)', 'Sous-maillot', 'Maillot', 'Casque', 'Couvre-chaussures', 'Bonnet sous le casque', 'Casquette sous le casque', 'Crème de chamois en tube de voyage', 'Lumière avant ≥ 800 lumens', 'Lumière arrière', 'Lumière arrière de secours', 'Batterie de dérailleur de rechange chargée', 'Chargeur de batterie de dérailleur', 'Mini-pompe', 'Sous-maillot mérinos (à la place du fin)'];
const PIED_NOMS = ['Chaussures adaptées au terrain, déjà rodées', 'Short ou collant de course', 'Haut technique respirant', 'Casquette ou bandeau'];
const SPORT_ITEM = (cat, nom) => ['Réparation', 'Pièces et entretien', 'Contrôle avant départ'].includes(cat) || VELO_NOMS.includes(nom) ? 'velo' : cat === 'Équipement à pied' || PIED_NOMS.includes(nom) ? 'pied' : '';
// 3.38 : détail affiché sous certains éléments (par nom, vaut aussi pour les listes déjà créées)
const DETAIL_ITEM = { 'Petite trousse de soins': 'Pansements, compresses · Biseptine (désinfectant) · Doliprane (paracétamol) · Imodium (lopéramide) · Gaviscon (anti-acide) · Nok (anti-frottement)' };
const MODELE = remonteElec([
  ['Réparation','6 mèches de rechange','o','o'],['Réparation','Chambre à air TPU','o','o'],['Réparation','2 démonte-pneus','o','o'],['Réparation','Multi-outil','o','o'],['Réparation','1 attache rapide','o','o'],['Réparation','Rustine de pneu','p','o'],['Réparation','2 paires de gants jetables','p','o'],
  ['Pièces et entretien','Patte de dérailleur de rechange','o','o'],['Pièces et entretien','Plaquettes de frein de rechange','n','o'],['Pièces et entretien','30-60 ml de liquide préventif','n','p'],['Pièces et entretien','Démonte-obus','n','p'],['Pièces et entretien','Lubrifiant chaîne conditions humides (15-30 ml)','p','o',['long']],['Pièces et entretien','Chiffon microfibre','p','o',['long']],['Pièces et entretien','4 colliers Rilsan','o','o'],['Pièces et entretien','2 m de chatterton enroulé sur la pompe','o','o'],
  ['Contrôle avant départ','Pression des pneus','o','o'],['Contrôle avant départ','Niveau de liquide préventif','n','o'],['Contrôle avant départ','Usure plaquettes','p','o'],['Contrôle avant départ','Batterie du dérailleur à 100 %','o','o'],['Contrôle avant départ','Piles ou batteries des manettes','o','o'],['Contrôle avant départ','Serrage potence','p','o'],['Contrôle avant départ','Serrage prolongateurs','p','o'],['Contrôle avant départ','Serrage collier de selle','p','o'],['Contrôle avant départ','Fixation des sacoches','p','o'],['Contrôle avant départ','Transmission nettoyée et lubrifiée la veille','p','o'],
  ['Vêtements portés','Cuissard (meilleure peau de chamois)','o','o'],['Vêtements portés','Sous-maillot','o','o'],['Vêtements portés','Maillot','o','o'],['Vêtements portés','Tour de cou','o','o'],['Vêtements portés','Gants','o','o'],['Vêtements portés','Chaussettes','o','o'],['Vêtements portés','Casque','o','o'],['Vêtements portés','Lunettes','o','o'],['Vêtements portés','Manchettes','o','o',['tempere']],['Vêtements portés','Sous-maillot mérinos (à la place du fin)','o','o',['froid']],['Vêtements portés','Jambières ou collant','o','o',['froid']],['Vêtements portés','Gants chauds','o','o',['froid']],['Vêtements portés','Couvre-chaussures','o','o',['froid']],['Vêtements portés','Bonnet sous le casque','p','o',['froid']],['Vêtements portés','Casquette sous le casque','p','p',['chaud']],['Vêtements portés','Crème solaire','o','o',['chaud']],
  ['Vêtements en sac','Veste imperméable','o','o'],['Vêtements en sac','Chaussettes sèches','p','o',['long']],['Vêtements en sac','Crème de chamois en tube de voyage','n','o',['long']],['Vêtements en sac','Doudoune synthétique légère (nuit sous 8 °C)','n','p',['froid']],
  ['Électronique','GPS chargé, trace GPX chargée et vérifiée','o','o'],['Électronique','Montre chargée, suivi en direct activé et lien envoyé','o','o'],['Électronique','Téléphone chargé, cartes hors ligne','o','o'],['Électronique','Lumière avant ≥ 800 lumens','o','o',['nuit']],['Électronique','Lumière arrière','o','o'],['Électronique','Lumière arrière de secours','o','o',['nuit','long']],['Électronique','Lampe frontale','n','o',['nuit']],['Électronique','Batterie de dérailleur de rechange chargée','p','o'],['Électronique','Power bank 10 000 mAh minimum','p','o',['long']],['Électronique','Câbles pour tout recharger','p','o',['long']],['Électronique','Adaptateur secteur multi-ports USB','n','p',['long']],['Électronique','Chargeur de batterie de dérailleur','n','p',['long']],['Électronique','Mini-pompe','o','o'],
  ['Vêtements portés','Gilet réfléchissant (obligatoire la nuit hors agglomération)','o','o',['nuit']],['Sécurité et papiers','Couverture de survie','p','o'],['Sécurité et papiers','Petite trousse de soins','o','o'],['Sécurité et papiers','Un peu de liquide','o','o'],['Sécurité et papiers','Pièce d’identité','o','o'],['Sécurité et papiers','Numéro d’urgence de l’organisation','n','o'],
  ['Sommeil','Masque de sommeil pour les micro-siestes','n','o',['nuit']],
  // 3.6 : liste générique « à pied » (course, trail, rando, ski), volontairement courte en attendant des pratiquants
  ['Vêtements portés','Chaussures adaptées au terrain, déjà rodées','o','o'],['Vêtements portés','Short ou collant de course','o','o'],['Vêtements portés','Haut technique respirant','o','o'],['Vêtements portés','Casquette ou bandeau','p','o'],
  ['Équipement à pied','Sac ou gilet d’hydratation','o','o'],['Équipement à pied','Bâtons','p','p'],['Équipement à pied','Sifflet','p','o'],['Équipement à pied','Gobelet réutilisable (souvent obligatoire en course)','n','o'],['Équipement à pied','Crème anti-frottements','o','o',['long']],['Équipement à pied','Pansements ampoules','p','o',['long']],['Électronique','Playlist téléchargée hors ligne','p','o',['long']],['Électronique','Podcasts téléchargés hors ligne','p','o',['long']],['Électronique','Écouteurs à conduction osseuse (vérifier le règlement : certaines épreuves interdisent les écouteurs)','o','o',['long']]
].map(([cat, nom, entr, course, quand = []]) => unMode({ sport: SPORT_ITEM(cat, nom), id: 'm-' + (ANCIEN_ITEM[nom] || ((ANCIEN_NOM[cat] || cat) + '-' + nom)).normalize('NFD').replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase(), cat, nom, entr, course, quand })));

const ONGLETS = {
  arrets: { nom: 'Pauses', svg: '<path d="M4 20V8l8-4 8 4v12"/><path d="M8 20v-5a4 4 0 0 1 8 0v5"/><path d="M3 20h18"/>' },
  accueil: { nom: 'Accueil', svg: '<path d="M3 11l9-7 9 7M5 10v10h5v-6h4v6h5V10"/>' },
  sortie: { nom: 'Ma sortie', svg: '<path d="M4 19c3-1 4-6 8-7s5-5 8-8"/><circle cx="4" cy="19" r="2"/><path d="M17 3h4v4"/>' },
  checklist: { nom: 'Checklist', svg: '<path d="M9 6h11M9 12h11M9 18h11M4 6l1 1 2-2M4 12l1 1 2-2M4 18l1 1 2-2"/>' },
  calcul: { nom: 'Ravito', svg: '<path d="M12 3c3 4 6 7.5 6 11a6 6 0 0 1-12 0c0-3.5 3-7 6-11z"/>' },
  notes: { nom: 'Notes', svg: '<path d="M5 4h14v16H5zM8 9h8M8 13h8M8 17h5"/>' },
  velo: { nom: 'Vélo', svg: '<circle cx="6" cy="16" r="4"/><circle cx="18" cy="16" r="4"/><path d="M6 16l4-8h6l2 8M10 8l2 8h-6M13 5h3"/>' },
  reglages: { nom: 'Profil', svg: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1-4 4-6 8-6s7 2 8 6"/>' }
};
const MENU_DEFAUT = ['sortie', 'checklist', 'calcul'].map(id => ({ id, on: true, nom: '' }));

/* ===== Pression conseillée : formule du calculateur SRAM AXS (axs.sram.com),
   reconstituée depuis son code par un développeur indépendant (github.com/StefanOOEDevBot/mcp-tirepressure).
   Non officielle. Poids en kg, largeurs et diamètres en mm, résultat en bar. ===== */
const SRAM = {
  style: { route: 1.0, gravel: 0.9, vtt: 0.9 },
  jante: { crochet: 1.03, hookless: 0.955, chambre: 1.05 },
  carcasse: { fine: 1.025, standard: 1.0, renforcee: 0.95 },
  surface: { sec: 1.0, mouille: 0.9 },
  position: { av: 0.94, ar: 1.0 },
  // largeur interne de jante « nominale » pour une largeur de pneu
  nominale: [[18, 22, 15], [22, 25, 17], [25, 29, 19], [29, 35, 21], [35, 47, 23], [47, 58, 25], [58, 66, 30], [66, 72, 35], [72, 84, 45], [84, 96, 55], [96, 113, 76], [114, 133, 94]]
};
function pressionSram({ poids, pneu, jante_int, diam, style, jante, carcasse, surface, position }) {
  const nom = SRAM.nominale.find(([a, b]) => pneu >= a && pneu < b)?.[2] ?? 0;
  const s = pneu + 0.4 * (jante_int - nom);
  const c = 4 * Math.PI ** 2 * (diam / 2 + s / 2) * (s / 2);
  let psi = 10 ** 8.684670773 * c ** -1.304556655 * (1 + (2.2 * poids - 180) * 0.0025) * SRAM.position[position]
    * SRAM.jante[jante] * SRAM.style[style] * SRAM.surface[surface] * SRAM.carcasse[carcasse];
  let bar = psi * 0.0689476;
  if (jante === 'hookless') bar = Math.min(bar, 4.96); // limite des jantes sans crochet
  return bar;
}
function pressionConseillee(p) {
  const typ = SRAM.style[p.typev] ? p.typev : 'gravel', DEF = { route: [9, 28], gravel: [13, 40], vtt: [14, 57] }[typ];
  const pvel = +p.pvel || DEF[0], pneu = +p.pneu || DEF[1], poids = (+p.pcy || 0) + pvel;
  if (!(+p.pcy)) return null;
  const base = { poids, pneu, jante_int: +p.jint || 25, diam: +p.diam || 622, style: SRAM.style[p.typev] ? p.typev : 'gravel', jante: SRAM.jante[p.jante] ? p.jante : 'crochet', carcasse: SRAM.carcasse[p.carc] ? p.carc : 'standard' };
  const r = {};
  for (const surface of ['sec', 'mouille']) for (const position of ['av', 'ar']) r[surface + '_' + position] = pressionSram({ ...base, surface, position });
  for (const position of ['av', 'ar']) r['moy_' + position] = (r['sec_' + position] + r['mouille_' + position]) / 2; // 4.2 : une seule valeur affichée, entre sec et mouillé
  return { total: poids, pneu, defauts: [!(+p.pvel) && `vélo chargé ${DEF[0]} kg`, !(+p.pneu) && `pneus de ${DEF[1]} mm`].filter(Boolean), ...r };
}

/* ===== Stockage local : tout reste sur l'appareil de la personne ===== */
const Store = (() => {
  const KEY = 'ultra-carnet:v1';
  const vide = () => ({ init: false, liste: [], coches: {}, mode: 'course', notes: {}, entretien: {}, velo: { nom: '', km: 0 }, pressions: [], profil: { ...PROFIL_DEFAUT }, menu: MENU_DEFAUT.map(m => ({ ...m })) });
  let S = vide(), ok = true;
  try { S = Object.assign(vide(), JSON.parse(localStorage.getItem(KEY) || '{}')); } catch (e) { ok = false; }
  const subs = new Set();
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) { ok = false; } subs.forEach(f => f()); };
  return {
    get: () => S, ok: () => ok, sub: f => subs.add(f),
    set(k, v) { S[k] = v; save(); },
    put(coll, o) { S[coll][o.id] = o; save(); },
    del(coll, id) { delete S[coll][id]; save(); },
    exporter: () => { // 3.87 (revue) : la sortie en cours (date, arrêts, champs) part aussi dans la sauvegarde ; la trace GPX elle-même non
      let enCours = null; try { const so = JSON.parse(localStorage.getItem('ultra-carnet:sortie') || 'null'); if (so) { const { gpx, osm, ...reste } = so, ca = JSON.parse(localStorage.getItem('ultra-carnet:calcul') || 'null'), g = (osm?.points || []).filter(o => o.garde && o.ok).map(o => Math.round(o.km) + (o.type === 'commerce' ? '' : 'e')); if (ca && g.length) ca.rav = [ca.rav, ...g].filter(Boolean).join(', '); enCours = { sortie: { ...reste, gpx: gpx ? { nom: gpx.nom, km: gpx.km, dplus: gpx.dplus } : null }, calcul: ca }; } } catch (e) {}
      return JSON.stringify({ format: 'ultra-carnet', version: 1, date: new Date().toISOString(), ...S, notes: Object.values(S.notes), entretien: Object.values(S.entretien), enCours }, null, 1); },
    importer(txt) {
      const d = JSON.parse(txt);
      if (d.format !== 'ultra-carnet') throw new Error('ce fichier ne vient pas de ce carnet.');
      const n = vide();
      for (const k of ['liste', 'coches', 'mode', 'velo', 'pressions', 'profil', 'menu', 'velos', 'veloActif', 'chaussures', 'v27', 'v36', 'v399', 'v43', 'v417', 'hist', 'propVu']) if (d[k] != null) n[k] = d[k];
      (d.notes || []).forEach(x => x?.id && (n.notes[x.id] = x));
      (d.entretien || []).forEach(x => x?.id && (n.entretien[x.id] = x));
      n.init = true; S = n; save();
      try { if (d.enCours?.sortie) { const so = { ...d.enCours.sortie }; if (so.gpx && !so.gpx.pts) delete so.gpx; localStorage.setItem('ultra-carnet:sortie', JSON.stringify(so)); } if (d.enCours?.calcul) localStorage.setItem('ultra-carnet:calcul', JSON.stringify(d.enCours.calcul)); } catch (e) {}
      return Object.keys(n.notes).length + Object.keys(n.entretien).length;
    },
    effacer() { S = vide(); save(); }
  };
})();

/* ===== Interface ===== */
{
const $ = i => document.getElementById(i);
const fr = (x, d = 1) => (+x).toLocaleString('fr-FR', { maximumFractionDigits: d });
const hm = h => { const m = Math.round(h * 60); return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`; };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const dfr = s => { const [y, m, d] = String(s).split('-').map(Number); return y ? new Date(y, m - 1, d).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' }) : ''; };
const jours = s => { const [y, m, d] = String(s).split('-').map(Number); return Math.round((new Date(new Date().toDateString()) - new Date(y, m - 1, d)) / 864e5); };
const S = Store.get;
if (Array.isArray(S().menu) && !S().menu.some(m => m.id === 'sortie')) Store.set('menu', [{ id: 'sortie', on: true, nom: '' }, ...S().menu]); // 2.10 : test de Ma sortie en onglet
if (S().init && !S().v213) { // 2.13 : gilet réfléchissant obligatoire la nuit, rangé avec les vêtements portés
  const m = MODELE.find(i => ANCIEN_ITEM[i.nom]);
  Store.set('liste', (S().liste || []).map(i => i.id === m.id ? { ...i, cat: m.cat, nom: m.nom, entr: 'o', course: 'o' } : i)); Store.set('v213', true);
}
if (S().init && !S().v27) { // 2.7 : renommage, batterie de dérailleur rangée dans Électronique, Électronique remontée
  const vieux = 'm-' + 'Pièces et entretien-Batterie de dérailleur électronique'.normalize('NFD').replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase(), neuf = MODELE.find(m => m.nom === 'Batterie de dérailleur de rechange chargée').id;
  let l = (S().liste || []).map(i => i.cat === 'Couches d’appoint' ? { ...i, cat: 'Vêtements en sac' } : i);
  const v = l.find(i => i.id === vieux);
  if (v) { const n = l.find(i => i.id === neuf); if (n) { l = l.filter(i => i !== v); n.quand = []; if (S().coches[vieux]) S().coches[neuf] = true; } else v.cat = 'Électronique'; }
  Store.set('liste', remonteElec(l)); Store.set('v27', true);
}
if (S().init && !S().v338) { // 3.38 : trousse de soins toujours prévue, aussi à l'entraînement
  Store.set('liste', (S().liste || []).map(i => i.nom === 'Petite trousse de soins' ? { ...i, entr: 'o', course: 'o' } : i)); Store.set('v338', true);
}
if (false) { // 3.86 : plus de liste « à pied » (vélo seulement) // 3.6 : ajoute la liste « à pied » aux listes issues du modèle
  const ids = new Set(S().liste.map(i => i.id)); Store.set('liste', [...S().liste, ...MODELE.filter(m => m.sport === 'pied' && !ids.has(m.id)).map(m => ({ ...m }))]); Store.set('v36', true);
}
const DOUBLON_CT = /^\s*\d*\s*(x\s*)?(bidons?|flasques?|poches? à eau|gourdes?|pastilles?( d.électrolytes)?|électrolytes)\b/i; // 3.64 : déjà générés depuis Mes contenants
// 3.66 : éléments venus de la 1re version (catégories Hydratation / Alimentation), désormais calculés dans « Eau et nourriture »
const DOUBLON_V1 = /^(gels et barres|3-4 gels de secours|1 aliment salé|boisson glucidique en poudre|sac de cadre accessible|liste des commerces avec horaires|points d.eau repérés sur la trace|gilet d.hydratation avec poche)/i;
if (S().init && (S().liste || []).some(i => DOUBLON_V1.test(i.nom || ''))) Store.set('liste', S().liste.filter(i => !DOUBLON_V1.test(i.nom || '')));
if (S().init && (S().liste || []).some(i => DOUBLON_CT.test(i.nom || ''))) Store.set('liste', S().liste.filter(i => !DOUBLON_CT.test(i.nom || '')));
if (S().init && (S().liste || []).some(i => i.entr !== i.course)) Store.set('liste', S().liste.map(unMode)); // 3.50
if (S().init && S().menu && !S().v39) { Store.set('menu', MENU_DEFAUT.map(m => ({ ...m }))); Store.set('v39', true); } // menu personnalisé remis par défaut
// 3.99 : plus de choix « pluie » dans Ma sortie. La veste imperméable est toujours prévue ; les autres éléments perdent seulement cette condition
const VESTE = /^(veste|blouson)\b.*(imperm|pluie|gore)|^(veste|imperm[ée]able|k-?way)\s*$/i;
if (S().init && !S().v399) {
  let l = (S().liste || []).map(i => VESTE.test(i.nom || '') ? { ...i, entr: 'o', course: 'o', quand: [] } : i.quand?.includes('pluie') ? { ...i, quand: i.quand.filter(q => q !== 'pluie') } : i);
  if (l.length && !l.some(i => VESTE.test(i.nom || ''))) l = [...l, { ...MODELE.find(m => m.nom === 'Veste imperméable') }];
  Store.set('liste', l); Store.set('v399', true);
}
// 4.3 : carte bancaire et carte Vitale retirées une seule fois (nom exact : une ligne ajoutée ou renommée reste)
if (S().init && !S().v43) {
  Store.set('liste', (S().liste || []).filter(i => !/^\s*carte (bancaire|vitale)\s*$/i.test(i.nom || ''))); Store.set('v43', true);
}
// 4.4 : la 1re version groupait tout sur une ligne ; il en reste le liquide et la pièce d'identité (coche gardée)
const PAPIERS_V1 = /^\s*carte bancaire, liquide, identité, carte vitale\s*$/i;
if (S().init && (S().liste || []).some(i => PAPIERS_V1.test(i.nom || ''))) {
  const l = S().liste, coches = { ...S().coches }, garde = MODELE.filter(m => ['Un peu de liquide', 'Pièce d’identité'].includes(m.nom) && !l.some(i => i.id === m.id));
  const neuve = l.flatMap(i => { if (!PAPIERS_V1.test(i.nom || '')) return [i]; const r = garde.splice(0).map(m => ({ ...m, cat: i.cat })); if (coches[i.id]) r.forEach(m => coches[m.id] = true); delete coches[i.id]; return r; });
  Store.set('coches', coches); Store.set('liste', neuve);
}
// 4.17 : casque à conduction osseuse dans Électronique (il était en optionnel), une seule fois. Une ligne ajoutée à la main est déplacée aussi ; s'il y en a deux, il en reste une (coche gardée)
if (S().init && !S().v417) {
  const OSSEUX = /conduction|osseu|shokz/i, l = S().liste || [], c = l.filter(i => OSSEUX.test(i.nom || ''));
  if (c.length) {
    const modele = c.find(i => i.id.startsWith('m-')), perso = c.find(i => !i.id.startsWith('m-')), garde = { ...(perso || modele), id: (modele || perso).id, cat: 'Électronique', entr: 'o', course: 'o' };
    const coches = { ...S().coches }, faite = c.some(i => coches[i.id]);
    c.forEach(i => delete coches[i.id]); if (faite) coches[garde.id] = true;
    Store.set('coches', coches); Store.set('liste', l.flatMap(i => i === c[0] ? [garde] : c.includes(i) ? [] : [i]));
  }
  Store.set('v417', true);
}
$('ver').textContent = VERSION;

/* ---------- Toast avec annulation ---------- */
let toastT, toastUndo;
function toast(msg, undo) {
  $('toastmsg').textContent = msg; toastUndo = undo; $('toastbtn').hidden = !undo; $('toast').hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => $('toast').hidden = true, 6000);
}
$('toastbtn').addEventListener('click', () => { toastUndo?.(); $('toast').hidden = true; });

/* ---------- Menu et navigation ---------- */
// 3.9 : menu fixe (plus de personnalisation) ; Vélo n'apparaît que si l'activité de la sortie est du vélo
const veloVisible = () => { try { return enVelo(); } catch (e) { return true; } };
const menuActif = () => MENU_DEFAUT.filter(m => m.id !== 'velo' || veloVisible());
const nomOnglet = m => (m.nom || '').trim() || ONGLETS[m.id].nom;
function renderNav() {
  // Accueil fixe + 5 onglets au plus ; Paramètres s'ouvre depuis l'engrenage de l'accueil
  // 3.4.2 : mêmes pages que les tuiles de l'accueil, pictos en pastilles rondes ; cachée sur l'accueil (CSS)
  const items = [{ id: 'accueil', nom: '' }, ...menuActif().slice(0, 5)];
  $('nav').hidden = !S().init; placerSortie();
  $('nav').innerHTML = items.map(m => `<a href="#${m.id}"><i><svg viewBox="0 0 24 24" aria-hidden="true">${ONGLETS[m.id].svg}</svg></i>${esc(nomOnglet(m))}</a>`).join('');
  marquerNav();
}
function vueCourante() {
  if (!S().init) return 'bienvenue';
  const h0 = location.hash.slice(1), h = { arrets: 'calcul', notes: 'reglages', velo: 'reglages' }[h0] || h0, dispo = ['accueil', ...menuActif().map(m => m.id), 'reglages']; // 3.88 : ancien lien Pauses → Ravito
  return dispo.includes(h) ? h : 'accueil';
}
function marquerNav() { const v = vueCourante(); document.querySelectorAll('#nav a').forEach(a => a.hash === '#' + v ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')); }
function route() {
  const v = vueCourante();
  ['bienvenue', 'accueil', 'sortie', 'checklist', 'calcul', 'notes', 'velo', 'reglages'].forEach(n => $('v-' + n).hidden = n !== v);
  if (v === 'calcul') renderArrets();
  if (v === 'reglages' && typeof ouvrirSec === 'function') ouvrirSec(history.state?.sub || null);
  if (v === 'accueil') renderAccueil(); else if (S().init && !S().accueilVu && v !== 'bienvenue') Store.set('accueilVu', true);
  placerSortie();
  marquerNav(); scrollTo(0, 0);
}
/* Historique : l'accueil est toujours la page du dessous, pour que le retour Android y ramène
   au lieu de quitter l'appli. Chaque page ouverte a sa profondeur n (accueil = 0). */
let profondeur = history.state?.n ?? 0;
(() => {
  const h = location.hash.slice(1);
  if (history.state == null && S().init && h && h !== 'accueil') {
    history.replaceState({ n: 0 }, '', '#accueil'); history.pushState({ n: 1 }, '', '#' + h); profondeur = 1;
  } else if (history.state == null) history.replaceState({ n: 0 }, '', location.hash || '#accueil');
})();
let remplace = false; // changement de page par la barre : remplace l'entrée au lieu d'en empiler une
addEventListener('hashchange', () => {
  if (history.state == null && remplace) { remplace = false; history.replaceState({ n: profondeur }, ''); }
  else if (history.state == null) { profondeur = location.hash === '#accueil' ? 0 : profondeur + 1; history.replaceState({ n: profondeur }, ''); }
  else profondeur = history.state.n;
  route();
});
function allerAccueil() { if (profondeur > 0 && history.state?.n === profondeur) history.go(-profondeur); else location.replace('#accueil'); }
$('nav').addEventListener('click', e => { const a = e.target.closest('a'); if (!a) return; e.preventDefault(); allerPage(a.hash.slice(1)); });

/* Navigation entre pages par la barre du bas : remplace l'entrée d'historique, l'accueil reste dessous */
const ordrePages = () => ['accueil', ...menuActif().slice(0, 5).map(m => m.id)];
function allerPage(id) {
  if (id === vueCourante()) return;
  if (id === 'accueil') return allerAccueil();
  if (vueCourante() === 'accueil') { location.hash = '#' + id; return; }
  remplace = true; location.replace('#' + id);
}
/* ---------- Première ouverture ---------- */
document.querySelectorAll('[data-start]').forEach(b => b.addEventListener('click', () => {
  Store.set('liste', b.dataset.start === 'modele' ? MODELE.filter(i => i.sport !== 'pied').map(i => ({ ...i })) : []); // 3.86 : sans les articles « à pied »
  // 3.87 (revue) : le type de vélo choisi donne le terrain de Ma sortie ; contenants simples, signalés « à vérifier »
  const ty = $('w_typev').value, neuf = !Array.isArray(S().profil?.contenants);
  Store.set('profil', { ...PROFIL_DEFAUT, ...S().profil, pcy: +$('w_pcy').value || '', typev: ty, ...(neuf ? { contenants: [{ id: 'c1', nom: 'Bidon', ml: 750, n: 2, sel: true }], ctVerif: true } : {}), pp47: true });
  if (ACTIVITES[ty]) { sortie.terrain = ty; memoSortie(); if ($('s_terrain')) $('s_terrain').value = ty; }
  if (b.dataset.start === 'vide') edition = true;
  Store.set('v399', true); Store.set('v43', true); Store.set('v417', true); Store.set('init', true);
  location.hash = '#accueil'; route();
}));
$('wimp').addEventListener('change', async e => {
  const f = e.target.files?.[0]; if (!f) return;
  try { restaurer(await f.text(), 'Sauvegarde restaurée.'); }
  catch (err) { $('wimpmsg').textContent = 'Impossible de restaurer : ' + (err.message || 'fichier illisible.'); }
});

/* ---------- Ma sortie : décrit la sortie, filtre la checklist. Les champs recopient ceux de « Ravito » (une seule source). ---------- */
/* Activités : fam = vélo, pied (allure min/km), marche (règle de Naismith), ski (ski de randonnée).
   v = vitesse sur le plat par défaut (km/h). */
const ACTIVITES = {
  route: { nom: 'vélo de route', fam: 'velo', v: 25 }, gravel: { nom: 'gravel roulant', fam: 'velo', v: 19 }, cassant: { nom: 'gravel cassant', fam: 'velo', v: 15 },
  vtt: { nom: 'VTT', fam: 'velo', v: 13 }, bikepacking: { nom: 'bikepacking', fam: 'velo', v: 16 },
};
// 3.86 : Vialtra est une appli de vélo seulement. Ces noms servent à afficher les sorties anciennes ; elles ne comptent pas pour la vitesse.
const ANCIENNES = { course: 'course à pied', trail: 'trail', rando: 'randonnée', marche: 'marche nordique', skirando: 'ski de randonnée' };
const VIT_TERRAIN = Object.fromEntries(Object.entries(ACTIVITES).map(([k, a]) => [k, a.v]));
const activite = () => ACTIVITES[sortie.terrain] || ACTIVITES.gravel;
const enVelo = () => activite().fam === 'velo';
/* Équivalence dénivelé selon l'activité (km « à plat » ajoutés pour 100 m de D+, part rendue en descente) :
   vélo = réglage kmd (1,5) et 30 % rendus ; course et trail = 1 km par 100 m (km-effort), rien rendu ;
   rando et marche = règle de Naismith (1 h par 600 m de montée) ; ski de randonnée = environ 350 m de montée à l'heure. */
function prTemps(pr, v, act = activite()) {
  if (act.fam === 'velo') return { ...pr, kmd: (+pr.mind || 5) * v / 60, desc: 0.3 }; // 3.19 : réglage en minutes ajoutées par 100 m de montée
  const kmd = act.fam === 'pied' ? 1 : act.fam === 'marche' ? v / 6 : v / 3.5;
  return { ...pr, kmd, desc: act.fam === 'ski' ? 0.6 : 0 }; // en ski, la descente va vite
}
/* 3.78 : vitesse sur le plat selon la durée de roulage.
   Loi de puissance v(T) = A × T^-k, ajustée sur les sorties de référence du vélo (durée, vitesse sur le plat).
   Une seule sortie : k = 0,07 (hypothèse prudente, soit environ -7 % quand la durée triple). Deux sorties ou plus,
   de durées assez différentes (×1,5) : k calculé sur elles, borné entre 0,02 et 0,2. Sans sortie : vitesse de
   l'activité, supposée tenue sur 5 h. Ce modèle remplace la baisse linéaire « fat » pour le vélo (pas de double compte). */
var K_DEF = 0.07, T_DEF = 5;
function veloCourant() { const st = S(); return enVelo() ? (st.velos || []).find(x => x.id === st.veloActif) : null; }
function modeleV(refs, vdef) {
  const R = (refs || []).filter(r => r.h > 0 && r.v > 0);
  if (!R.length) return { lnA: Math.log(vdef) + K_DEF * Math.log(T_DEF), k: K_DEF, n: 0, perso: false };
  // 3.80 : pondéré (w : les sorties récentes pèsent plus) ; la pente est tirée vers K_DEF, une sortie isolée ne fait pas tout basculer
  const W = R.map(r => r.w ?? 1), Ws = W.reduce((s, w) => s + w, 0), X = R.map(r => Math.log(r.h)), Y = R.map(r => Math.log(r.v));
  const xm = X.reduce((s, x, i) => s + W[i] * x, 0) / Ws, ym = Y.reduce((s, y, i) => s + W[i] * y, 0) / Ws;
  let k = K_DEF, perso = false;
  const hs = R.map(r => r.h);
  if (R.length >= 2 && Math.max(...hs) / Math.min(...hs) >= 1.5) {
    const sxx = X.reduce((s, x, i) => s + W[i] * (x - xm) ** 2, 0), sxy = X.reduce((s, x, i) => s + W[i] * (x - xm) * (Y[i] - ym), 0);
    const kf = Math.min(0.2, Math.max(0.02, -sxy / sxx)); k = (kf * Ws + K_DEF) / (Ws + 1); perso = true;
  }
  return { lnA: ym + k * xm, k, n: R.length, perso };
}
const vDeT = (m, T) => Math.exp(m.lnA - m.k * Math.log(Math.max(1, T)));
var vAutoMemo = { cle: '', v: 0, T: 0 };
function vAuto() {
  const km = +$('km').value || 0; if (!km || !enVelo()) return null;
  const refs = refsModele(), dp = +$('dplus').value || 0, pf = { ...PROFIL_DEFAUT, ...S().profil };
  const cle = JSON.stringify([km, dp, refs, pf.mind, sortie.terrain]);
  if (vAutoMemo.cle === cle) return vAutoMemo;
  const m = modeleV(refs, VIT_TERRAIN.gravel), kT = (VIT_TERRAIN[sortie.terrain] || VIT_TERRAIN.gravel) / VIT_TERRAIN.gravel;
  let v = vDeT(m, T_DEF) * kT, T = T_DEF;
  for (let i = 0; i < 12; i++) { T = tempsRoulage(km, v, dp, prTemps(pf, v), null, 0); const v2 = vDeT(m, T) * kT; if (Math.abs(v2 - v) < 0.01) { v = v2; break; } v = v2; }
  vAutoMemo = { cle, v: Math.round(v * 10) / 10, T, m }; return vAutoMemo;
}
function appliquerVAuto() {
  const info = $('vinfo'); if (!info) return;
  if (!enVelo()) { info.innerHTML = ''; return; }
  if (sortie.vman) { info.innerHTML = 'Saisie à la main · <button type="button" class="lien" id="vauto">Revenir au calcul auto</button>'; return; }
  const r = vAuto(); if (!r) { info.textContent = ''; return; }
  $('v').value = r.v;
  info.textContent = `Pour ${hm(r.T)} de roulage`;
}
document.addEventListener('click', e => { if (e.target.id === 'vauto') { sortie.vman = false; memoSortie(); calc(); memoCalc(); renderChecklist(); } });
const lireAllure = t => { const m = String(t).trim().match(/^(\d+)(?:[:'h,.](\d{1,2}))?$/); if (!m) return 0; const min = +m[1] + (m[2] ? (m[2].length === 1 && /[,.]/.test(t) ? +m[2] / 10 : +m[2] / 60) : 0); return min > 0 ? 60 / min : 0; };
const ecrireAllure = v => { if (!(v > 0)) return ''; const s = Math.round(3600 / v); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
function majActivite() {
  const a = activite(), pied = a.fam === 'pied';
  $('vbox').hidden = pied; $('allurebox').hidden = !pied;
  if (pied && document.activeElement !== $('allure')) $('allure').value = ecrireAllure(+$('v').value);
  $('svelobox').hidden = !enVelo() || (S().velos || []).length < 2;
}
const SORTIE_KEY = 'ultra-carnet:sortie';
let sortie = { terrain: 'gravel' };
try { sortie = { ...sortie, ...JSON.parse(localStorage.getItem(SORTIE_KEY) || '{}') }; } catch (e) {}
if (!ACTIVITES[sortie.terrain]) sortie.terrain = 'gravel'; // 3.86 : activité retirée → gravel
const memoSortie = () => { try { localStorage.setItem(SORTIE_KEY, JSON.stringify(sortie)); } catch (e) {} };
function contexte() {
  const ch = chrono(), h = ch?.total || 0;
  const N = calculNuit(), nuit = !!N && N.total > 0.05;
  const c = $('c').value;
  // 3.87 (revue) : la température la plus basse (souvent la nuit) décide aussi des vêtements chauds
  const tm = $('tmin').value === '' ? null : +$('tmin').value, cm = tm == null ? c : condTemp(tm);
  return { fam: activite().fam, h, nuit, N, long: h > 8, froid: c === 'froid' || cm === 'froid', tempere: c === 'tempere' || cm === 'tempere', chaud: c === 'chaud' };
}
/* ---------- Nuit : position du soleil (formules NOAA), calculée hors ligne.
   Il fait nuit quand le soleil est à plus de 6° sous l'horizon (fin du crépuscule civil). ---------- */
function hauteurSoleil(d, lat, lon) {
  const r = Math.PI / 180, T = (d.getTime() / 86400000 + 2440587.5 - 2451545) / 36525;
  const L0 = (280.46646 + T * (36000.76983 + T * 0.0003032)) % 360, M = 357.52911 + T * (35999.05029 - 0.0001537 * T), e = 0.016708634 - T * (0.000042037 + 0.0000001267 * T);
  const C = Math.sin(M * r) * (1.914602 - T * (0.004817 + 0.000014 * T)) + Math.sin(2 * M * r) * (0.019993 - 0.000101 * T) + Math.sin(3 * M * r) * 0.000289;
  const om = 125.04 - 1934.136 * T, lam = L0 + C - 0.00569 - 0.00478 * Math.sin(om * r);
  const eps = 23 + (26 + (21.448 - T * (46.815 + T * (0.00059 - T * 0.001813))) / 60) / 60 + 0.00256 * Math.cos(om * r);
  const decl = Math.asin(Math.sin(eps * r) * Math.sin(lam * r)), y = Math.tan(eps * r / 2) ** 2;
  const eqt = 4 / r * (y * Math.sin(2 * L0 * r) - 2 * e * Math.sin(M * r) + 4 * e * y * Math.sin(M * r) * Math.cos(2 * L0 * r) - 0.5 * y * y * Math.sin(4 * L0 * r) - 1.25 * e * e * Math.sin(2 * M * r));
  const utc = ((d.getTime() / 60000) % 1440 + 1440) % 1440, ha = (utc + eqt + 4 * lon) / 4 - 180;
  const cz = Math.sin(lat * r) * Math.sin(decl) + Math.cos(lat * r) * Math.cos(decl) * Math.cos(ha * r);
  return 90 - Math.acos(Math.max(-1, Math.min(1, cz))) / r;
}
const LIEU_DEFAUT = { lat: 46.6, lon: 2.4, nom: 'centre de la France' };
// Moment de la sortie (t = heures depuis le départ) à l'heure de la journée, avec le jour si la sortie passe minuit
function heureA(t, total = chrono()?.total || 0) {
  const d0 = debutSortie(), d = new Date(Math.round((d0.getTime() + t * 3600e3) / 6e4) * 6e4), fin = new Date(d0.getTime() + Math.max(t, total) * 3600e3);
  return `${fin.toDateString() !== d0.toDateString() ? d.toLocaleDateString('fr-FR', { weekday: 'short' }) + ' ' : ''}${d.getHours()} h ${String(d.getMinutes()).padStart(2, '0')}`;
}
function debutSortie() {
  const d = $('sdate').value || today(), [hh, mm] = ($('cafdep').value || '08:00').split(':').map(Number);
  const [y, mo, j] = d.split('-').map(Number); return new Date(y, mo - 1, j, hh, mm || 0);
}
function posA(g, k) {
  const P = g.pts; if (k <= P[0][2]) return { lat: P[0][0], lon: P[0][1] };
  for (let i = 1; i < P.length; i++) if (P[i][2] >= k) { const a = P[i - 1], b = P[i], f = (k - a[2]) / ((b[2] - a[2]) || 1); return { lat: a[0] + f * (b[0] - a[0]), lon: a[1] + f * (b[1] - a[1]) }; }
  return { lat: P.at(-1)[0], lon: P.at(-1)[1] };
}
function calculNuit() {
  const c = chrono(); if (!c) return null;
  const km = c.km, h = c.total, g = sortie.gpx && Math.abs(sortie.gpx.km - km) < 1 ? sortie.gpx : null, lieu = sortie.lieu || LIEU_DEFAUT, kmA = c.kA;
  const t0 = debutSortie().getTime(), pas = 5 / 60, periodes = [];
  let cur = null;
  for (let t = 0; t <= h + 1e-9; t += pas) {
    const p = g ? posA(g, kmA(t)) : lieu, noir = hauteurSoleil(new Date(t0 + t * 3600e3), p.lat, p.lon) < -6;
    if (noir && !cur) cur = { de: t, a: t }; else if (noir) cur.a = t; else if (cur) { periodes.push(cur); cur = null; }
  }
  if (cur) periodes.push(cur);
  periodes.forEach(x => { x.a = Math.min(h, x.a + pas); x.duree = x.a - x.de; });
  return { total: periodes.reduce((t, x) => t + x.duree, 0), periodes, t0, source: g ? 'la trace' : lieu.nom };
}
const LUMIERES = [['lum_av', 'Lumière avant', /lumi[eè]re avant/i], ['lum_ar', 'Lumière arrière', /lumi[eè]re arri[eè]re(?! de secours)/i], ['lum_fr', 'Lampe frontale', /lampe frontale/i]];
function bilanLumieres(N) {
  const p = { ...PROFIL_DEFAUT, ...S().profil }, besoin = (N?.total || 0) * 1.2;
  return LUMIERES.map(([k, nom, re]) => { const a = +p[k] || 0; return { k, nom, re, a, besoin, recharges: a && besoin > a ? Math.ceil(besoin / a) - 1 : 0 }; });
}
var nuitDer = null;
function renderNuit(N) {
  nuitDer = N; const el = $('nuitinfo'); if (!el) return;
  if (!N) { el.innerHTML = ''; return; }
  const clock = t => { const d = new Date(N.t0 + t * 3600e3); return `${d.getHours()} h ${String(d.getMinutes()).padStart(2, '0')}`; };
  if (!N.total) { el.innerHTML = ''; return; } // 3.84 : la nuit est dans le résumé de la sortie
  const L = bilanLumieres(N), connues = L.filter(l => l.a);
  el.innerHTML = ''; return; // 3.85 : les lumières sont dans la checklist seulement
  el.innerHTML = (connues.length ? `<div class="lums">${connues.map(l => `<span class="${l.recharges ? 'alerte' : 'ok'}">${esc(l.nom)} : ${l.recharges ? `${l.recharges} recharge${l.recharges > 1 ? 's' : ''}` : '✓'}</span>`).join('')}</div>` : '');
}
const COND_NOM = { froid: 'froid', tempere: 'tempéré', chaud: 'chaud', nuit: 'nuit', long: 'plus de 8 h' };
const SPORT_ID = Object.fromEntries(MODELE.filter(m => m.sport).map(m => [m.id, m.sport]));
const sportOk = (it, ctx) => { const s = it.sport ?? SPORT_ID[it.id]; return !s || (s === 'velo') === (ctx.fam === 'velo'); };
const visible = (it, ctx) => sportOk(it, ctx) && (!it.quand?.length || it.quand.some(t => ctx[t]));
function renderSortie() {
  $('s_terrain').value = sortie.terrain; majActivite();
  const x = contexte(), km = +$('km').value || 0;
  $('sortie').classList.toggle('vide', !km);
  $('sresume').textContent = km ? `${fr(km, 0)} km · ${hm(x.h)} · ${fr(tempSortie(), 0)} °C${x.nuit ? ` · ${hm(x.N.total)} de nuit` : ''}` : 'à remplir';
  renderNuit(x.N); renderTemps(chrono()); if (typeof renderStuiles === 'function') { renderStuiles(); if (sAuto && SSEC.length) { sAuto = false; if (!sortie.remplie) (SSEC.find(s => resumeSortie(s.k)[1]) || SSEC[0]).c.open = true; } }
}
$('sf').addEventListener('input', e => {
  const id = e.target.id;
  if (id === 'gpx') return;
  if (id === 'rav') noms = {};
  if (id === 's_terrain') {
    sortie.terrain = e.target.value; const vv = (S().velos || []).find(x => x.id === S().veloActif);
    sortie.vman = false; $('v').value = VIT_TERRAIN[sortie.terrain]; memoSortie(); majActivite(); renderNav();
  }
  if (id === 'allure') { const v = lireAllure(e.target.value); if (v) $('v').value = Math.round(v * 100) / 100; }
  if (id === 'v' && !$('allurebox').hidden) $('allure').value = ecrireAllure(+$('v').value);
  if (id === 'v' && enVelo()) sortie.vman = true;
  if (id === 'temp') { $('c').value = condTemp(tempSortie()); renderSud(); }
  sortie.remplie = true; memoSortie();
  calc(); memoCalc(); renderChecklist();
});

document.addEventListener('click', e => { if (e.target.closest('#modsortie, .vers-sortie')) ouvrirBloc('sortie'); });

function renderPris(cts) {
  const sans = sortie.sans || [];
  if ($('pris').contains(document.activeElement)) return;
  $('pris').innerHTML = cts.filter(x => +x.n > 0 && +x.ml > 0).map(x => `<label class="chip"><input type="checkbox" data-ct="${esc(x.id)}"${sans.includes(x.id) ? '' : ' checked'}><span>${esc(x.n)} × ${esc(x.nom)} ${fr(x.ml, 0)} ml</span></label>`).join('') || '<p class="hint">Aucun contenant : ajoute-les dans <a href="#reglages">Profil</a>.</p>';
}
$('pris').addEventListener('change', e => {
  const id = e.target.dataset.ct; if (!id) return;
  const sans = new Set(sortie.sans || []); if (e.target.checked) sans.delete(id); else sans.add(id);
  sortie.sans = [...sans]; memoSortie(); calc(); renderChecklist();
});

/* ---------- Checklist ---------- */
const liste = () => S().liste || [];
const NIV = { o: 'oui', p: 'option', n: 'non' };
let edition = false, ouverts = {};

let voirMasques = false;
/* Trois blocs sur la même page, dans cet ordre ; rien n'est caché, la barre compte le total. */
const BLOCS = [['materiel', 'Matériel'], ['vetements', 'Vêtements'], ['alim', 'Eau et nourriture', 'Alimentation']];
const blocDe = c => /^v[êe]tement/i.test(c) ? 'vetements' : /eau et nourriture|aliment|hydrat|nourrit|boire|manger/i.test(c) ? 'alim' : 'materiel';
let blocOuvert = null;
/* Ma sortie : onglet du menu s'il est affiché (test 2.10), sinon vignette en tête de checklist.
   Pour revenir à la vignette : masquer l'onglet « Ma sortie » dans Paramètres > Menu. */
const sortieOnglet = () => menuActif().some(m => m.id === 'sortie');
function placerSortie() {
  const o = sortieOnglet(), hote = o ? $('sortiehote') : $('sortie');
  if ($('sf').parentElement !== hote) hote.appendChild($('sf'));
  $('sortie').classList.toggle('lien', o);
  if (o) $('sortie').open = false;
}
function ouvrirBloc(id) {
  if (id === 'sortie' && sortieOnglet()) { location.hash = '#sortie'; return; }
  blocOuvert = id;
  document.querySelectorAll('details.vignette[data-bloc]').forEach(d => d.open = d.dataset.bloc === id);
  const d = document.querySelector(`details.vignette[data-bloc="${id}"]`);
  if (d) requestAnimationFrame(() => { if (d.getBoundingClientRect().top < 0) d.scrollIntoView({ block: 'start' }); });
}
document.addEventListener('click', e => {
  const sm = e.target.closest('details.vignette[data-bloc]>summary'); if (!sm) return;
  e.preventDefault(); const d = sm.parentElement, id = d.dataset.bloc;
  ouvrirBloc(d.open ? null : id);
});
let etatChecklist = null;
/* ---------- Accueil : présentation courte (repliée après la première visite) et tableau de bord ---------- */
const TUILES = {
  sortie: 'Décris ta prochaine sortie : distance, date, météo, trace GPX.',
  checklist: "Tout ce qu'il faut emporter, adapté à ta sortie.",
  calcul: 'Eau, sel et glucides à prévoir, et où te ravitailler.',
  notes: "Ce qui a marché, ce qui a coincé, à l'écrit ou à la voix.",
  velo: 'Entretien, usure des pièces et pression des pneus.',
  arrets: 'Commerces, points d\'eau, siestes, hôtels et restaurants sur ta route.'
};
function etatVelo() {
  const st = S(), km = +(st.velo || {}).km || 0, ents = entretiensVelo();
  if (!ents.length) return 'Aucun entretien noté';
  const der = t => ents.filter(e => e.type === t).sort((a, b) => b.date.localeCompare(a.date))[0], a = [];
  SUIVIS.forEach(t => { if (resteEnt(t, der(t), km).alerte) a.push(SEUILS[t].a); });
  return a.length ? a.join(' · ') : 'Rien à faire pour l’instant';
}
function etatTuile(id) {
  if (id === 'sortie') { const km = +$('km').value || 0; if (!sortie.remplie || !km) return 'À remplir'; const d = $('sdate').value; return $('sresume').textContent.replace(/ · \d+ h \d+ ·/, ' ·') + (d ? ' · ' + new Date(d + 'T12:00').toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }) : ''); }
  if (id === 'checklist') return etatChecklist ? (etatChecklist.total && etatChecklist.fait === etatChecklist.total ? 'Tout est prêt ✓' : `${etatChecklist.fait} / ${etatChecklist.total} cochés`) : '';
  if (id === 'calcul') return sortie.remplie && +$('km').value && dernierCalc?.b?.h ? `${fr(dernierCalc.b.eauL)} L d'eau · ${dernierCalc.b.pieces} portions · ${dernierCalc.b.pastilles} pastille${dernierCalc.b.pastilles > 1 ? 's' : ''} (électrolytes)` : 'Remplis ta sortie d’abord';
  if (id === 'notes') { const n = Object.keys(S().notes || {}).length; return n ? `${n} note${n > 1 ? 's' : ''}` : 'Aucune note'; }
  if (id === 'velo') return etatVelo();
  if (id === 'arrets') { const c = chrono(), n = c ? [...lireRavitos(), ...osmRavitos()].filter(r => r.km < c.km).length : 0, sie = lireSiestes().length; return n || sie ? `${n} pause${n > 1 ? 's' : ''} · ${sie} sieste${sie > 1 ? 's' : ''}` : 'Aucune pause prévue'; }
  return '';
}
var aOuvert = null;
document.addEventListener('toggle', e => { const d = e.target; if (!d.classList?.contains('nvig') || !d.open) return; document.querySelectorAll('#v-notes details.nvig').forEach(x => { if (x !== d) x.open = false; }); }, true);
document.addEventListener('click', e => { const b = e.target.closest?.('[data-bilan]'); if (!b) return; setTimeout(() => { const d = SSEC.find(s => s.k === 'hist')?.c; if (d) { d.open = true; d.scrollIntoView({ block: 'start' }); } }, 80); });
document.addEventListener('toggle', e => { const d = e.target; if (!d.classList?.contains('avig')) return; if (d.open) { aOuvert = d.dataset.asec; document.querySelectorAll('#tuiles details.avig').forEach(x => { if (x !== d) x.open = false; }); } else if (aOuvert === d.dataset.asec) aOuvert = null; }, true);
/* 3.79 : un seul champ, la vitesse tenue sur 5 h (ref src 'base').
   « Affiner avec un GPX » ajoute chaque sortie avec sa durée exacte. Les anciennes estimations restent dans la liste. */
const estBase = r => r.src === 'base' || (r.src === 'estim' && Math.abs(r.h - 5) < 0.01);
function refsModele() {
  // 3.80 : vitesse de 5 h saisie + sorties de l'historique (même vélo, bilan rempli, non exclues), récentes d'abord
  const vv = veloCourant(); if (!vv) return [];
  // 3.87 (revue : le terrain ne changeait plus la vitesse) : chaque vitesse est ramenée à l'équivalent gravel roulant selon son terrain
  const nz = (v, t) => v * VIT_TERRAIN.gravel / (VIT_TERRAIN[t] || VIT_TERRAIN.gravel), tv = ACTIVITES[vv.typev] ? vv.typev : 'gravel';
  const base = (vv.refs || []).filter(r => r.v > 0 && r.h > 0).map(r => ({ h: r.h, v: nz(r.v, tv), w: 1 }));
  const H = (S().hist || []).filter(e => e.velo === vv.id && e.bilan?.vPlat > 0 && e.bilan?.h > 0 && !e.bilan.ign && !e.bilan.groupe && (!e.act || ACTIVITES[e.act]?.fam === 'velo'))
    .sort((x, y) => (y.date || '').localeCompare(x.date || ''));
  // 3.82 : la récence se compte parmi les sorties de durée voisine (×1,5) : une vieille 15 h garde son poids face aux sorties courtes récentes
  return [...base, ...H.map((e, i) => { const rang = H.slice(0, i).filter(x => Math.abs(Math.log(x.bilan.h / e.bilan.h)) < Math.log(1.5)).length; return { h: e.bilan.h, v: nz(e.bilan.vPlat, e.act), w: Math.max(0.2, 0.85 ** rang) }; })];
}
function renderRefs() {
  const vv = veloCourant(); $('vrefbox').hidden = !vv; $('vrefs').hidden = true;
  if (!vv) return;
  const refs = refsModele(), m = modeleV(refs, VIT_TERRAIN.gravel), b = (vv.refs || []).find(estBase), tv = ACTIVITES[vv.typev] ? vv.typev : 'gravel';
  const inp = $('vr5'); if (document.activeElement !== inp) inp.value = b ? String(b.v).replace('.', ',') : '';
  inp.placeholder = fr(vDeT(m, 5) * VIT_TERRAIN[tv] / VIT_TERRAIN.gravel);
  const R = [...refs].sort((x, y) => x.h - y.h), bizarre = R.some((r, k) => R.slice(k + 1).some(q => q.h >= r.h * 1.3 && q.v > r.v));
  $('vrwarn').hidden = !bizarre;
}
function ajouterRef(ref) { const st = S(), vv = veloCourant(); if (!vv) return; let R = vv.refs || []; if (ref.src === 'base') R = R.filter(r => !estBase(r)); else R = R.filter(r => !(r.src === 'gpx' && r.nom === ref.nom && Math.abs(r.h - ref.h) < 0.01)); vv.refs = [...R, ref]; delete vv.vcal; Store.set('velos', st.velos); }
document.addEventListener('change', e => {
  if (e.target.id !== 'vr5') return; const v = +String(e.target.value).replace(',', '.');
  if (!e.target.value.trim()) { const st = S(), vv = veloCourant(); if (vv) { vv.refs = (vv.refs || []).filter(r => !estBase(r)); Store.set('velos', st.velos); } return; }
  if (!(v > 3 && v < 80)) { e.target.value = ''; return; }
  ajouterRef({ h: 5, v, src: 'base' });
}, true); // capture : avant lireProfil, qui redessine le champ
document.addEventListener('click', e => {
});
function renderAccueil() {
  const vu = !!S().accueilVu;
  $('intro').hidden = vu && !introOuverte;
  { const pn = (S().profil?.prenom || '').trim(); $('salut').hidden = !pn; $('salut').textContent = pn ? `Salut ${pn}` : ''; }
  { const p = S().profil || {}; $('regalerte').hidden = +p.pcy > 0 && (!enVelo() || +p.pneu > 0) && !p.ctVerif; } $('introbtn').setAttribute('aria-expanded', !$('intro').hidden); if (typeof renderSauv === 'function') renderSauv();
  // 3 gros chiffres quand la sortie est remplie
  const ch = chrono(), N = contexte().N, pct = etatChecklist?.total ? Math.round(etatChecklist.fait / etatChecklist.total * 100) : 0;
  $('chiffres').hidden = !(sortie.remplie && ch);
  if (ch) $('chiffres').innerHTML = [[pct + ' %', 'préparé'], [N?.total ? hm(N.total).replace(' h 00', ' h') : '0 h', 'de nuit'], [dernierCalc?.b ? fr(dernierCalc.b.eauL) + ' L' : '—', "d'eau"]].map(([v, t]) => `<div><b>${v}</b><span>${t}</span></div>`).join('');
  // 3.76 : accueil en vignettes repliables comme Profil et Vélo ; ouverte = à quoi sert la page + un bouton pour y aller
  $('chiffres').hidden = true;
  const att = bilanAttendu();
  $('tuiles').innerHTML = menuActif().slice(0, 5).map(m => { const et = etatTuile(m.id), vide = (m.id === 'sortie' && !sortie.valide) || /^À remplir|Remplis ta sortie/.test(et);
    return `<a class="vignette avig${vide ? ' vide' : ''}" href="#${m.id}"><b><i><svg viewBox="0 0 24 24" aria-hidden="true">${ONGLETS[m.id].svg}</svg></i>${esc(nomOnglet(m))}</b><span>${esc(et)}</span></a>`; }).join('');
  if (att) $('tuiles').insertAdjacentHTML('afterbegin', `<a class="vignette avig vide" href="#sortie" data-bilan="${att.id}"><b><i><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12l4 4 10-10"/></svg></i>Bilan de ta sortie</b><span>${dCourt(att.date)} · ${fr(att.km, 0)} km</span></a>`);
}
/* 3.88 : Pauses fusionnée dans Ravito. Le plan (siestes et restos compris) est en tête ;
   où manger et l'export GPS sont des vignettes repliées dessous. */
function renderArrets() {
  majCarte();
  renderExport(); renderOsm(); renderFiche();
  const P = sortie.osm?.points, nb = t => (P || []).filter(o => o.type === t).length, pris = t => (P || []).filter(o => o.type === t && o.ok).length;
  $('arsans').hidden = !!sortie.gpx?.pts || !chrono() || manquesPlan().length > 0; // l'alerte le dit déjà
  $('ajbox').hidden = !chrono();
  $('arverif').hidden = !nb('eau') && !nb('commerce') && !nb('cim');
  { const d = document.querySelector('details[data-xsec="resto"]'), n = repasRoute().reduce((x, r) => x + r.lieux.length, 0); d.hidden = !$('osmresto').innerHTML || !sortie.gpx;
    d.querySelector('summary span').textContent = [pris('resto') ? `${pris('resto')} choisi${pris('resto') > 1 ? 's' : ''}` : '', n ? `${n} proposé${n > 1 ? 's' : ''}` : ''].filter(Boolean).join(' · '); }
  const g = $('gpxexp'); if (!g.hidden) g.querySelector('summary span').textContent = 'Trace + arrêts';
}
/* ---------- Mode jour / nuit : Auto (thème du téléphone, sinon soleil à ta position) → Jour → Nuit ---------- */
const THEME_KEY = 'ultra-carnet:theme';
const ICO_THEME = { auto: '<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor"/>', jour: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>', nuit: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>' };
const NOM_THEME = { auto: 'automatique', jour: 'jour', nuit: 'nuit' };
const mqSombre = matchMedia('(prefers-color-scheme: dark)');
function appliquerTheme() {
  const choix = localStorage.getItem(THEME_KEY) || 'auto';
  let mode = choix;
  if (choix === 'auto') { const l = sortie.lieu || LIEU_DEFAUT; mode = mqSombre.matches || hauteurSoleil(new Date(), l.lat, l.lon) < -6 ? 'nuit' : 'jour'; }
  document.documentElement.dataset.mode = mode;
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', mode === 'jour' ? '#12302B' : '#0E1A1F');
  const lab = `Affichage : ${NOM_THEME[choix]}${choix === 'auto' ? ` (${mode} en ce moment)` : ''}. Toucher pour changer.`;
  document.querySelectorAll('[data-theme-btn]').forEach(b => { b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${ICO_THEME[choix]}</svg>`; b.setAttribute('aria-label', lab); b.title = lab; });
}
document.querySelectorAll('[data-theme-btn]').forEach(x => x.addEventListener('click', () => {
  const ordre = ['auto', 'jour', 'nuit'], c = localStorage.getItem(THEME_KEY) || 'auto', n = ordre[(ordre.indexOf(c) + 1) % 3];
  try { localStorage.setItem(THEME_KEY, n); } catch (e) {}
  appliquerTheme(); toast(`Affichage : ${NOM_THEME[n]}${n === 'auto' ? ' (suit le téléphone et le soleil)' : ''}.`);
}));
mqSombre.addEventListener?.('change', appliquerTheme); setInterval(appliquerTheme, 5 * 60e3); appliquerTheme();
let introOuverte = false;
$('introbtn').addEventListener('click', () => { introOuverte = !introOuverte; renderAccueil(); });
function renderChecklist() {
  const st = S(), mode = 'course', ctx = contexte();
  renderSortie();
  const duMode = liste().filter(it => it[mode] === 'o' || it[mode] === 'p');
  const gen = menuActif().some(m => m.id === 'calcul') ? aEmporter().map(i => ({ ...i, cat: 'Eau et nourriture', [mode]: 'o', gen: true })) : [];
  { const kmA = +st.velo?.km || 0, ents = entretiensVelo().sort((x, y) => y.date.localeCompare(x.date)); // 3.88 : un entretien à refaire = une ligne ; la cocher le note fait aujourd'hui
    SUIVIS.forEach(t => { if (resteEnt(t, ents.find(x => x.type === t), kmA).alerte) gen.push({ id: 'ent-' + t, nom: SEUILS[t].a, html: esc(SEUILS[t].a) + '<small class="det">Coche quand c\'est fait</small>', cat: 'Contrôle avant départ', [mode]: 'o', gen: true }); }); }
  { // 3.87 (revue) : une ligne d'eau ou de nourriture cochée se décoche si sa quantité change
    const vieux = gen.filter(i => st.coches[i.id] && st.coches[i.id] !== i.nom); if (vieux.length) { const c = { ...st.coches }; vieux.forEach(i => delete c[i.id]); Store.set('coches', c); return; } }
  const vis = duMode.filter(i => visible(i, ctx)), masques = duMode.filter(i => !visible(i, ctx));
  const items = [...gen, ...vis.filter(i => i[mode] === 'o')], optionnels = vis.filter(i => i[mode] === 'p');
  const cats = [...new Set(items.map(i => i.cat))].sort((a, b) => BLOCS.findIndex(x => x[0] === blocDe(a)) - BLOCS.findIndex(x => x[0] === blocDe(b)));
  const total = items.length, fait = items.filter(i => st.coches[i.id]).length;
  const pct = total ? fait / total * 100 : 0;
  $('prog').style.width = pct + '%';
  const pv = $('pvelo'), avant = +pv.dataset.pct || 0;
  pv.style.left = `calc(${pct / 100} * (100% - 62px))`;
  if (pct !== avant) { pv.classList.remove('roule'); void pv.offsetWidth; pv.classList.add('roule'); }
  pv.dataset.pct = pct;
  $('piste').setAttribute('aria-valuenow', Math.round(pct));
  $('piste').classList.toggle('fini', total > 0 && fait === total);
  $('status').textContent = `${fait} sur ${total} cochés`; etatChecklist = { fait, total };
  $('cats').hidden = edition; $('editor').hidden = !edition; $('reset').hidden = edition;
  $('editlist').innerHTML = edition ? 'Terminer' : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16zM14 6l4 4"/></svg>Modifier la liste';
  if (edition) return renderEditor();
  const pc = pressionConseillee({ ...PROFIL_DEFAUT, ...st.profil });
  const pression = i => enVelo() && !i.gen && /pression des pneus/i.test(i.nom) ? (pc ? ` <b class="qte">avant ${fr(pc.moy_av, 2)} · arrière ${fr(pc.moy_ar, 2)} bar</b> <em class="tag">moyenne sec / mouillé</em>` : ' <em class="tag">indique ton poids dans Profil</em>') : '';
  const BL = bilanLumieres(ctx.N), lum = i => { if (i.gen || !ctx.nuit) return ''; const l = BL.find(x => x.re.test(i.nom)); return !l ? '' : !l.a ? ` <em class="tag">${hm(l.besoin)} d'autonomie nécessaires</em>` : l.recharges ? ` <em class="tag alerte">${l.recharges} recharge${l.recharges > 1 ? 's' : ''}</em>` : ` <em class="tag">autonomie OK</em>`; };
  const ligne = (i, off, opt) => `<label class="item${st.coches[i.id] ? ' on' : ''}${off ? ' off' : ''}"><input type="checkbox" data-id="${esc(i.id)}"${st.coches[i.id] ? ' checked' : ''}><span>${i.gen ? i.html : esc(i.nom)}${DETAIL_ITEM[i.nom] ? `<small class="det">${DETAIL_ITEM[i.nom]}</small>` : ''}${pression(i)}${lum(i)}${i[mode] === 'p' && !opt ? '<em class="tag">optionnel</em>' : ''}${opt ? `<em class="tag">${esc(i.cat)}</em>` : ''}${off ? `<em class="tag">si ${esc(i.quand.map(t => COND_NOM[t] || t).join(' ou '))}</em>` : ''}</span></label>`;
  // Vignettes repliables : une seule ouverte à la fois (Ma sortie comprise), la vue d'ensemble reste sur un écran
  const coche = '<svg class="ok" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12l5 5 9-10"/></svg>';
  const vignette = (id, nom, its, contenu, note = '') => { const n = its.filter(i => st.coches[i.id]).length, fini = n === its.length;
    return `<details class="vignette${fini ? ' fini' : ''}" data-bloc="${id}"${blocOuvert === id ? ' open' : ''}><summary><b>${nom}</b><span>${fini ? coche + ' Complet' : `${n} / ${its.length}`}${note}</span></summary>${contenu}</details>`; };
  $('cats').innerHTML = BLOCS.map(([id, nom]) => {
    const cs = cats.filter(c => blocDe(c) === id), its = items.filter(i => blocDe(i.cat) === id); if (!its.length) return '';
    const manq = id === blocDe('Électronique') && ctx.nuit ? BL.filter(l => l.recharges && !items.some(i => !i.gen && l.re.test(i.nom))) : [];
    const alerteLum = manq.map(l => `<p class="hint lummanq">${esc(l.nom)} : ${l.recharges} recharge${l.recharges > 1 ? 's' : ''} à prévoir (pas dans ta liste)</p>`).join('');
    return vignette(id, nom, its, alerteLum + cs.map(c => { const ic = items.filter(i => i.cat === c), n = ic.filter(i => st.coches[i.id]).length;
      return `<div class="cat${n === ic.length ? ' done' : ''}">${c === nom ? '' : `<h4><b>${esc(c)}</b><span>${n === ic.length ? 'Complet' : `${n} / ${ic.length}`}</span></h4>`}${ic.map(i => ligne(i)).join('')}${c === 'Eau et nourriture' ? (dernierCalc?.pr?.alertes || []).map(t => `<div class="warn">${esc(t)}</div>`).join('') + '<p class="hint" style="margin:6px 0 0"><a href="#calcul">Détail du calcul, pauses et caféine →</a></p>' : ''}</div>`; }).join(''));
  }).join('') + (optionnels.length ? vignette('__opt', 'Optionnel', optionnels, optionnels.map(i => ligne(i, false, true)).join(''), ' · hors progression') : '') + (masques.length ? `<div class="masques"><button type="button" class="ghost small" id="voirmasq">${voirMasques ? 'Cacher' : 'Voir'} les ${masques.length} éléments inutiles pour cette sortie</button>${voirMasques ? masques.map(i => ligne(i, true)).join('') : ''}</div>` : '')
    || `<p class="empty">${liste().length ? 'Rien à emporter.' : 'Ta liste est vide. Touche « Modifier la liste » pour ajouter tes éléments.'}</p>`;
}
$('cats').addEventListener('click', e => { if (e.target.id === 'voirmasq') { voirMasques = !voirMasques; renderChecklist(); } });
$('cats').addEventListener('change', e => {
  const id = e.target.dataset.id; if (!id) return;
  if (id.startsWith('ent-') && e.target.checked) { const t = id.slice(4), x = { id: uid(), cree: new Date().toISOString(), velo: S().veloActif, type: t, piece: '', date: today(), km: +S().velo?.km || '', note: '', cout: '' }; Store.put('entretien', x); toast(`${t} noté fait aujourd'hui.`, () => Store.del('entretien', x.id)); return; }
  const c = { ...S().coches }; if (e.target.checked) c[id] = id.startsWith('bm-') ? (aEmporter().find(x => x.id === id)?.nom || true) : true; else delete c[id];
  Store.set('coches', c);
});
$('editor').addEventListener('submit', e => {
  e.preventDefault();
  const f = e.target, nouv = f.classList.contains('nouvcat');
  const cat = nouv ? f.querySelector('.ncat').value.trim() : f.dataset.addcat;
  const inp = nouv ? f.querySelector('.nnom') : f.querySelector('input'), nom = inp.value.trim();
  if (!cat) return f.querySelector('.ncat').focus();
  if (!nom) return inp.focus();
  ouverts[cat] = true;
  majListe(l => l.push({ id: uid(), cat, nom, entr: 'o', course: 'o' }));
  const suite = [...$('editor').querySelectorAll('form.ajout')].find(x => x.dataset.addcat === cat);
  suite?.querySelector('input')?.focus();
  toast(`« ${nom} » ajouté.`);
});
$('cats').addEventListener('click', e => { const d = e.target.closest('summary')?.parentElement; if (d?.dataset.cat) ouverts[d.dataset.cat] = !d.open; });
$('reset').addEventListener('click', () => {
  const avant = S().coches; if (!Object.keys(avant).length) return;
  ouverts = {}; Store.set('coches', {}); toast('Tout est décoché.', () => Store.set('coches', avant));
});
$('editlist').addEventListener('click', () => { edition = !edition; renderChecklist(); (edition ? $('editor') : $('cats')).scrollIntoView({ block: 'start' }); });

const selQ = i => { const q = i.quand?.length > 1 ? i.quand.join('|') : (i.quand?.[0] || ''); const opts = [['', 'Toujours'], ...Object.entries(COND_NOM).map(([k, v]) => [k, 'Si ' + v])]; if (q.includes('|')) opts.push([q, 'Si ' + i.quand.map(t => COND_NOM[t] || t).join(' ou ')]); return `<select data-k="quand" data-id="${esc(i.id)}" aria-label="Quand l'emporter">${opts.map(([v, l]) => `<option value="${esc(v)}"${v === q ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>`; };
function renderEditor() {
  const its = liste(), cats = [...new Set(its.map(i => i.cat))];
  const sel = (v, k, id) => `<select data-k="${k}" data-id="${esc(id)}" aria-label="À emporter">${Object.entries(NIV).map(([c, l]) => `<option value="${c}"${v === c ? ' selected' : ''}>${l[0].toUpperCase() + l.slice(1)}</option>`).join('')}</select>`;
  $('editor').innerHTML = `<p class="hint">Les changements s'enregistrent tout de suite. Pour chaque élément : à emporter ou non, et quand (toujours, ou seulement s'il fait froid, de nuit…). L'eau et la nourriture se calculent seules.</p>` + cats.map(c => `<h2>${esc(c)}</h2>${its.filter(i => i.cat === c).map(i =>
    `<div class="edit"><input type="text" data-k="nom" data-id="${esc(i.id)}" value="${esc(i.nom)}" aria-label="Élément">${sel(i.course, 'course', i.id)}${selQ(i)}<button type="button" class="danger" data-del="${esc(i.id)}" aria-label="Supprimer ${esc(i.nom)}">✕</button></div>`).join('')}<form class="ajout" data-addcat="${esc(c)}"><input type="text" placeholder="+ Ajouter…" aria-label="Ajouter un élément dans ${esc(c)}" enterkeyhint="done"><button type="submit" class="ghost small">Ajouter</button></form>`).join('') +
    `<form class="ajout nouvcat" data-addcat=""><h2>Nouvelle catégorie</h2><div class="form"><label>Catégorie<input type="text" class="ncat" placeholder="ex. Bivouac"></label><label>Premier élément<input type="text" class="nnom" placeholder="ex. Sac de couchage"></label></div><div class="row" style="margin-top:8px"><button type="submit">Créer</button><button type="button" class="ghost" id="amod">Ajouter le modèle ultra-vélo</button></div></form>`;
}
const majListe = f => { const l = liste().map(i => ({ ...i })); f(l); Store.set('liste', l); };
$('editor').addEventListener('change', e => {
  const { k, id } = e.target.dataset; if (!k) return;
  majListe(l => { const it = l.find(i => i.id === id); if (!it) return; if (k === 'quand') it.quand = e.target.value ? e.target.value.split('|') : []; else it[k] = e.target.value.trim() || it[k]; if (k === 'course') it.entr = it.course; });
});
$('editor').addEventListener('click', e => {
  const d = e.target.dataset?.del;
  if (d) { const avant = liste(); const it = avant.find(i => i.id === d); majListe(l => l.splice(l.findIndex(i => i.id === d), 1)); toast(`« ${it?.nom} » supprimé.`, () => Store.set('liste', avant)); }
  if (e.target.id === 'amod') {
    const avant = liste(), ids = new Set(avant.map(i => i.id));
    majListe(l => MODELE.forEach(m => !ids.has(m.id) && l.push({ ...m })));
    toast('Modèle ajouté à ta liste.', () => Store.set('liste', avant));
  }
});

/* ---------- Calcul ---------- */
let noms = {};
// « 62 » = commerce, « 140e » = point d'eau seul
// 3.65 : durée facultative après @ : « 62@20 », « 140e@5 », siestes « 10.5@30 » (heures de course)
const lireRavitos = () => $('rav').value.split(/[;,\s]+/).filter(Boolean).map((t, i) => { const m = t.trim().match(/^(\d+(?:[.]\d+)?)\s*(e)?(?:@(\d+))?$/i); return m ? { km: +m[1], eau: !!m[2], min: m[3] != null ? +m[3] : null, man: i } : null; }).filter(r => r && r.km > 0);
// 3.98 : une sieste est accrochée à un km (« km312@180 »), pour rester au bon endroit quand les arrêts changent ; les anciennes saisies en heures restent lues
const lireSiestes = () => $('cafsieste').value.split(/[;,\s]+/).map(t => { const m = t.trim().match(/^(km)?(\d+(?:[.]\d+)?)(?:@(\d+))?$/); return m ? { h: m[1] ? null : +m[2], km: m[1] ? +m[2] : null, min: m[3] != null ? +m[3] : null } : null; }).filter(s => s && (s.h > 0 || s.km > 0));
// les mêmes, avec l'heure de course et le km des deux
const siestesPlacees = () => { const c = chrono(); return c ? lireSiestes().map((s, i) => ({ i, min: s.min, h: s.h ?? c.tA(s.km), km: s.km ?? c.kA(s.h) })).filter(s => s.km < c.km + 1) : []; };
const ecrireSiestes = L => { $('cafsieste').value = L.map(s => (s.km != null ? 'km' + Math.round(s.km * 10) / 10 : s.h) + (s.min != null ? '@' + s.min : '')).join(', '); };
const ecrireRavitos = L => { $('rav').value = L.map(r => Math.round(r.km * 10) / 10 + (r.eau ? 'e' : '') + (r.min != null ? '@' + r.min : '')).join(', '); };
const EAU_SEULE = /eau|fontaine|cimeti|water|source|robinet|tap/i;
const CALC_KEY = 'ultra-carnet:calcul';
const CHAMPS = ['km', 'dplus', 'v', 'temp', 'tmin', 'c', 'rav', 'sdate', 'cafdep', 'cafon', 'cafsieste', 'parr'];
const coche = k => k === 'cafon';
try { const c = JSON.parse(localStorage.getItem('ultra-carnet:cafeine') || '{}'); ['cafon', 'cafsieste'].forEach(k => { if (k in c) { if (k === 'cafon') $(k).checked = c[k]; else $(k).value = c[k]; } }); } catch (e) {} // anciennes versions
try { const p = JSON.parse(localStorage.getItem(CALC_KEY) || '{}'); CHAMPS.forEach(k => { if (k in p) { if (coche(k)) $(k).checked = p[k]; else $(k).value = p[k]; } }); } catch (e) {}
if (!$('sdate').value) $('sdate').value = today();
try { if (!('temp' in JSON.parse(localStorage.getItem(CALC_KEY) || '{}'))) { $('temp').value = { froid: 5, tempere: 15, chaud: 27 }[$('c').value] ?? 15; } } catch (e) {}
$('c').value = condTemp(tempSortie());
const memoCalc = () => { try { localStorage.setItem(CALC_KEY, JSON.stringify(Object.fromEntries(CHAMPS.map(k => [k, coche(k) ? $(k).checked : $(k).value])))); } catch (e) {} };

/* Plan d'arrêts : à chaque arrêt, l'eau jusqu'au prochain point d'eau et la nourriture
   jusqu'au prochain commerce ouvert. Les pastilles et la caféine ne s'achètent pas en route : tout part du départ. */
/* 3.87 (revue : horaires affichés mais pas lus) : lecture simple des horaires OpenStreetMap.
   Comprend « 24/7 », « Mo-Sa 08:00-19:00; Su 09:00-12:00 », « off », plusieurs plages. Sinon : null (inconnu). */
const FERIES = ['1-1', '5-1', '5-8', '7-14', '8-15', '11-1', '11-11', '12-25']; // jours fériés français à date fixe
const JOURS_OSM = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
function ouvertA(oh, d) {
  if (!oh) return null; const s = oh.trim(); if (s === '24/7') return true;
  const jour = d.getDay(), min = d.getHours() * 60 + d.getMinutes(); let vu = false, res = null;
  const ferie = FERIES.includes(`${d.getMonth() + 1}-${d.getDate()}`);
  for (const regle of s.split(';').map(x => x.trim().replace(/^(PH|SH),\s*(?=[MTWFS][a-z])/, '').replace(/,\s*(PH|SH)\b/g, '')).filter(Boolean)) {
    if (/^(PH|SH)\b/.test(regle)) { if (ferie && /^PH\s+(off|closed)$/i.test(regle)) return false; continue; } // 3.98 : règle des jours fériés, fréquente en France
    const m = regle.match(/^((?:(?:Mo|Tu|We|Th|Fr|Sa|Su)(?:-(?:Mo|Tu|We|Th|Fr|Sa|Su))?,?)+)\s+(.+)$/) || regle.match(/^()(\d.+)$/);
    if (!m) return null;
    const jours = m[1] ? new Set(m[1].split(',').filter(Boolean).flatMap(p => { const [x, y] = p.split('-').map(j => JOURS_OSM.indexOf(j)); if (y == null || y < 0) return [x]; const L = []; for (let k = x; ; k = (k + 1) % 7) { L.push(k); if (k === y) break; } return L; })) : new Set([0, 1, 2, 3, 4, 5, 6]);
    if (!jours.has(jour)) continue;
    vu = true; const corps = m[2].trim();
    if (/^(off|closed)$/i.test(corps)) { res = false; continue; }
    const plages = corps.split(',').map(p => p.trim().match(/^(\d\d?):(\d\d)-(\d\d?):(\d\d)$/));
    if (plages.some(p => !p)) return null;
    res = plages.some(p => { const a = +p[1] * 60 + +p[2], b = +p[3] * 60 + +p[4]; return b > a ? min >= a && min < b : min >= a || min < b; });
  }
  return vu ? res : false;
}
// Un commerce à l'heure où tu passes : true = ouvert, false = fermé, null = horaires inconnus (la nuit, inconnu = sans doute fermé)
function ouvertPassage(o, t) {
  if (o.h24) return true;
  const d = new Date(debutSortie().getTime() + t * 3600e3), v = ouvertA(o.oh, d), h = d.getHours();
  return v === null && (h >= 21 || h < 7) && ({ ...PROFIL_DEFAUT, ...S().profil }).fermnuit !== 'non' ? false : v;
}
function planRavitos(km, ravs, p, cap, C, prof, pris = []) {
  if (!km) { $('ravfigs').innerHTML = ''; $('seg').innerHTML = '<p class="empty">Saisis une distance ou importe une trace.</p>'; return null; }
  const [hh, mm] = ($('cafdep').value || '08:00').split(':').map(Number), dep = hh + (mm || 0) / 60;
  const nomDe = (r, eau) => noms[Math.round(r)] || (eau ? `Point d'eau km ${fr(r, 0)}` : `Pause km ${fr(r, 0)}`);
  const stops = [{ km: 0, nom: 'Départ', type: 'depart' }, ...ravs.sort((x, y) => x.km - y.km).map(r => ({ km: r.km, nom: r.nom || nomDe(r.km, r.eau), type: r.eau ? 'eau' : 'commerce', h24: r.h24, oh: r.oh, cim: r.cim, cand: r.cand, resto: r.resto, cle: r.cle, man: r.man })), { km, nom: 'Arrivée', type: 'arrivee' }];
  const chP = chrono();
  stops.forEach(s => {
    s.t = tempsA(s.km); s.clock = (dep + s.t) % 24; s.nuit = s.clock >= 21 || s.clock < 7;
    s.r = chP ? chP.rA(s.km) : s.t; // heures de roulage : on ne compte ni boisson ni nourriture pendant les pauses et le sommeil
    s.ouv = s.type === 'commerce' ? ouvertPassage(s, s.t) : null; s.ferme = s.ouv === false;
    s.ouvert = s.type === 'depart' || (s.type === 'commerce' && !s.ferme);
    s.eauDispo = s.ouvert || s.type === 'eau';
  });
  const suivant = (i, cle) => { for (let j = i + 1; j < stops.length; j++) if (stops[j][cle] || stops[j].type === 'arrivee') return j; };
  const pieces = h => Math.ceil(h * C.glucidesH / p.gParPiece);
  // Où et quand on est à sec, avec x heures de roulage de réserve à partir de l'arrêt s ; « avant quoi » pour l'alerte
  const aSec = (s, x) => { const k = chP.kDeR(s.r + x); return `au km ${fr(k, 0)}, vers ${heureA(chP.tA(k))}`; }, avant = (j, quoi) => stops[j].type === 'arrivee' ? `avant l'arrivée (km ${fr(stops[j].km, 0)})` : `prochain ${quoi} au km ${fr(stops[j].km, 0)}`;
  // où ajouter un arrêt : un peu avant d'être à sec, assez loin pour qu'un seul arrêt suffise quand c'est possible
  const avantSec = (s, x, rMin) => { const sec = chP.kDeR(s.r + x), tot = Math.ceil(chP.kDeR(Math.max(s.r, rMin))); return Math.max(1, tot <= sec ? Math.max(tot, Math.floor(s.km + 0.9 * (sec - s.km))) : Math.floor(s.km + 0.9 * (sec - s.km))); };
  const avantNuit = (s, k) => { let q = k; while (q > s.km + 1 && ouvertPassage({}, tempsA(q)) === false) q--; return q > s.km + 1 ? q : k; }; // un magasin ouvert, donc avant la nuit
  const alertes = [];
  stops.slice(0, -1).forEach((s, i) => {
    if (s.eauDispo) { const j = suivant(i, 'eauDispo'), L = prof.eau(stops[j].r) - prof.eau(s.r), duree = prof.quand(prof.eau(s.r) + cap) - s.r; s.eau = { L: Math.min(L, cap), jusqua: stops[j], trop: L - cap }; if (L > cap + 0.05) (s.manque ||= []).push({ eau: true, sec: chP.kDeR(s.r + duree), ici: avantSec(s, duree, prof.quand(prof.eau(stops[j].r) - cap)), a: stops[j].km, txt: `À sec d'eau ${aSec(s, duree)} : ${avant(j, "point d'eau")}.` }), alertes.push(`Entre ${s.nom} et ${stops[j].nom} (${fr(stops[j].km - s.km, 0)} km) : ${fr(L)} L à boire pour ${fr(cap)} L de capacité. Repère un point d'eau.`); }
  });
  // 3.68 : tout part du départ tant que ça tient dans « Portions que je peux emporter » ;
  // sinon on n'achète en route que quand le stock ne suffit plus jusqu'au prochain commerce ouvert, et on refait le plein.
  const pmax = Math.max(1, +({ ...PROFIL_DEFAUT, ...S().profil }).pmax || 20), rate = C.glucidesH / p.gParPiece, tFin = stops.at(-1).r;
  const reste = s => Math.ceil(rate * (tFin - s.r) - 1e-9);
  let B = 0, maxCarry = 0;
  stops.slice(0, -1).forEach((s, i) => {
    if (!s.ouvert) return;
    const j = suivant(i, 'ouvert'), stock = Math.max(0, B - rate * s.r), besoin = rate * (stops[j].r - s.r);
    if (i === 0 || stock + 1e-9 < besoin) {
      const n = Math.max(0, Math.min(pmax, reste(s)) - Math.floor(stock));
      if (besoin > pmax + 1) (s.manque ||= []).push({ sec: chP.kDeR(s.r + pmax / rate), ici: avantNuit(s, avantSec(s, pmax / rate, stops[j].r - pmax / rate)), a: stops[j].km, txt: `Plus rien à manger ${aSec(s, pmax / rate)} : ${avant(j, 'commerce')}.` }), alertes.push(`Entre ${s.nom} et ${stops[j].nom} (${fr(stops[j].km - s.km, 0)} km) : il faudrait ${Math.ceil(besoin)} portions, plus que les ${pmax} que tu peux emporter. Prévois un commerce de plus ou augmente ce réglage dans le Profil.`);
      if (n > 0 || i === 0) { B += n; s.manger = { n, jusqua: stops[j], km: stops[j].km - s.km }; maxCarry = Math.max(maxCarry, Math.floor(stock) + n); }
    }
  });
  const maxM = { nom: '', manger: { n: maxCarry } };
  const fermes = stops.filter(s => s.ferme);
  const heure = c => { const m = Math.round(c * 60) % 1440; return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`; };
  $('ravfigs').innerHTML = [
    ['key', stops[0].manger.n, `portions de ${fr(p.gParPiece, 0)} g de glucides (${fr(stops[0].manger.n * p.gParPiece, 0)} g) au départ${B > stops[0].manger.n ? `, le reste acheté en route` : ', pour toute la sortie'}`],
    ['key', maxM.manger.n, `portions au plus à porter en même temps (tu peux en emporter ${pmax})`],
    ['', fermes.length, `commerce${fermes.length > 1 ? 's' : ''} sans doute fermé${fermes.length > 1 ? 's' : ''} à ton passage`]
  ].map(([k, v, t]) => `<div class="fig ${k}"><b>${v}</b><span>${t}</span></div>`).join('');
  const statut = s => (s.type === 'depart' ? 'Départ' : s.cim ? 'Cimetière, eau probable' : s.type === 'eau' ? "Point d'eau" : s.ferme ? 'Fermé la nuit' : s.h24 ? 'Ouvert 24 h/24' : 'Commerce') + (s.oh && !s.h24 ? `<br><small>${esc(s.oh)}</small>` : '');
  const typeP = s => s.type === 'depart' ? ['Départ', ''] : s.cim ? ['Cimetière', 'eau'] : s.type === 'eau' ? ["Point d'eau", 'eau'] : s.ferme ? ['Fermé la nuit', 'ferme'] : s.h24 ? ['24 h/24', 'com'] : ['Commerce', 'com'];
  $('seg').innerHTML = `<div class="pauses">${stops.slice(0, -1).map(s => { const [t, c] = typeP(s);
    return `<div class="pz"><div class="pzh"><b>${esc(s.nom)}</b><span class="pzt ${c}">${t}</span></div><div class="pzm">km ${fr(s.km, 0)} · ${heure(s.clock)}${s.oh && !s.h24 ? ` · ${esc(s.oh)}` : ''}</div>
<div class="pzv"><div class="${s.eau?.trop > 0 ? 'alert' : ''}"><b>${s.eau ? fr(s.eau.L) + ' L' : '—'}</b><span>eau${s.eau ? ` → km ${fr(s.eau.jusqua.km, 0)}` : ''}</span></div><div><b>${s.manger ? s.manger.n : '—'}</b><span>portions${s.manger ? (s.type === 'depart' ? ' au départ' : ' à acheter') : ''}</span></div></div></div>`; }).join('')}
<div class="pz fin"><div class="pzh"><b>Arrivée</b></div><div class="pzm">km ${fr(km, 0)} · ${heure(stops.at(-1).clock)}</div></div></div>` +
    alertes.map(t => `<div class="warn">${esc(t)}</div>`).join('') +
    (ravs.length ? '' : `<p class="hint">Ajoute tes pauses dans Ma sortie ou importe une trace.</p>`) +
    `<p class="hint">Pastilles et caféine : tout part du départ.</p>`;
  // 3.71 : plan concret. Départ : tout plein. À chaque point d'eau, on ne remplit que si ce qui reste
  // ne suffit pas jusqu'au prochain point d'eau ; on refait alors le plein de tous les contenants (pastilles et doses comprises).
  // 3.87 (revue : 3,9 L au départ pour 2,5 L nécessaires, plein complet 9 km avant l'arrivée) : on ne remplit que ce qu'il faut
  // jusqu'à l'arrivée, contenant par contenant (pastilles d'abord, puis énergétique, puis eau plate). En route, on remplit
  // seulement si ce qui reste ne suffit pas jusqu'au prochain point d'eau.
  const eauDe = (a, b) => prof.eau(b) - prof.eau(a), elecs = pris.filter(x => typeCt(x) === 'elec'), ens = pris.filter(x => typeCt(x) === 'energ');
  const ordre = [...pris].sort((x, y) => ['elec', 'energ', 'plate'].indexOf(typeCt(x)) - ['elec', 'energ', 'plate'].indexOf(typeCt(y)));
  const remplir = L => { let reste = L; const out = []; ordre.forEach(x => { for (let u = 0; u < x.n && reste > 0.05; u++) { const v = Math.min(x.ml / 1000, reste); out.push({ x, v }); reste -= v; } }); return out; };
  const compter = f => { f.forEach(({ x, v }) => { if (typeCt(x) === 'elec') pastilles += ppPlein(x, v); if (typeCt(x) === 'energ') doses[x.id] = (doses[x.id] || 0) + 1; }); };
  let pastilles = 0; const doses = Object.fromEntries(ens.map(x => [x.id, 0]));
  const L0 = Math.min(cap, prof.eau(tFin)); stops[0].fill = remplir(L0); stops[0].litres = L0; compter(stops[0].fill);
  // jusqu'où va l'eau après un plein ; rien si l'alerte rouge le dit déjà
  const tient = (s, L) => { const x = prof.quand(prof.eau(s.r) + L) - s.r; s.secKm = chP.kDeR(s.r + x); if (!s.manque?.some(m => m.eau)) s.tient = L >= eauDe(s.r, tFin) - 0.05 ? "Assez d'eau jusqu'à l'arrivée." : `Eau jusqu'au km ${aSec(s, x).slice(6)}.`; };
  let W = L0, tDer = 0; tient(stops[0], L0);
  stops.slice(1, -1).forEach((s, i0) => {
    const i = i0 + 1; W = Math.max(0, W - eauDe(tDer, s.r)); tDer = s.r; if (!s.eauDispo) return;
    const j = suivant(i, 'eauDispo'), besoin = eauDe(s.r, stops[j].r);
    s.reste = W;
    if (W + 1e-9 < besoin) { const cible = Math.min(cap, eauDe(s.r, tFin)), aj = Math.max(0, cible - W); s.remplir = true; s.fill = remplir(aj); s.litres = aj; compter(s.fill); W = cible; tient(s, W); }
  });
  return { stops, pastilles, doses, alertes, depart: stops[0].manger.n, max: maxM.manger.n, avecRavitos: ravs.length > 0, achats: stops.slice(1).filter(s => s.manger && s.manger.n > 0).map(s => ({ km: s.km, n: s.manger.n })) };
}

/* 3.98 (Vianney : « l'appli propose, c'est moi qui choisis ») : arrêts proposés le long de la trace.
   Le moins d'arrêts possible : on va aussi loin que l'eau et la nourriture emportées le permettent, puis on choisit le meilleur lieu
   avant d'être à court (ouvert au passage, horaires connus, près de la route). D'abord la nourriture, puis l'eau entre ces arrêts.
   eau(r) = litres bus après r heures de roulage, rPor = portions par heure. Les lieux gardés et les arrêts saisis comptent ; on ne propose rien
   dans les zones où un arrêt a été retiré (sortie.osm.sans). */
const cleO = o => `${o.id}@${Math.round(o.km)}`;
const douteux = o => o.quoi === 'Station-service' && (!o.boutique || o.h24); // pompe sans boutique connue, ou « 24/7 » : souvent un simple automate
/* 4.15 (Vianney : « privilégie les cimetières et les points d'eau plutôt que les commerces », plus rapide, vélo à l'abri du vol, de quoi se rincer) :
   pour l'eau, un commerce n'est proposé que s'il n'y a ni point d'eau ni cimetière assez loin devant. Un commerce où l'on achète à manger sert quand même à remplir.
   Cimetière (surtout la nuit, portail) ou robinet en hiver : on s'arrête plus tôt, pour garder de quoi atteindre la solution de secours. */
const eauPeuSure = o => o.type === 'cim' || (o.type === 'eau' && enHiver());
const nuitA = t => { const h = new Date(debutSortie().getTime() + t * 3600e3).getHours(); return enHiver() ? h >= 17 || h < 8 : h >= 20 || h < 8; };
const eauFermee = (o, t) => (o.type === 'eau' || o.type === 'cim') && !!o.oh && ouvertPassage(o, t) === false && ouvertA(o.oh, new Date(debutSortie().getTime() + t * 3600e3)) === false;
// Après un robinet incertain : la prochaine eau, de préférence plus sûre, à 40 km au plus
function secoursEau(o) {
  const L = (sortie.osm?.points || []).filter(x => x.km > o.km + 0.3 && x.km <= o.km + 40 && (x.type === 'eau' || x.type === 'cim' ? !eauFermee(x, tempsA(x.km)) : x.type === 'commerce' && !douteux(x) && ouvertPassage(x, tempsA(x.km)) !== false));
  const cout = x => x.km + (x.ecart || 0) + (eauPeuSure(x) ? 15 : 0) + (x.type === 'commerce' && ouvertPassage(x, tempsA(x.km)) === null ? 5 : 0);
  return L.sort((a, b) => cout(a) - cout(b))[0];
}
function proposerArrets(cap, eau, rPor, pmax, exclus) {
  const c = chrono(), P = sortie.osm?.points; if (!c || !P) return [];
  const fin = c.roulage, sans = sortie.osm.sans || [], jour = t => new Date(debutSortie().getTime() + t * 3600e3);
  const fixes = [...lireRavitos(), ...osmFixes()].filter(x => x.km < c.km).map(x => { const ok = x.eau || ouvertPassage(x, c.tA(x.km)) !== false; return { r: c.rA(x.km), eau: ok, com: ok && !x.eau }; });
  const cand = P.filter(o => o.ok && !o.garde && ['eau', 'cim', 'commerce'].includes(o.type) && !douteux(o) && o.km > 1 && o.km < c.km - 1 && !exclus.has(cleO(o)) && !sans.some(([a, b]) => o.km > a + 0.05 && o.km < b - 0.05)).map(o => {
    const com = o.type === 'commerce', t = c.tA(o.km); let malus = 4 * Math.max(0, (o.ecart || 0) - 0.1);
    if (com) {
      const v = ouvertPassage(o, t); if (v === false) return null;
      const d = jour(t); malus += 1 + (v === null ? (d.getDay() === 0 ? 4 : 2) : [-0.5, 0.75].some(x => ouvertPassage(o, t + x) === false) ? 2 : 0) + (o.quoi === 'Station-service' ? 1.5 : 0);
    } else { if (eauFermee(o, t)) return null; malus += o.type === 'cim' ? (nuitA(t) ? 3 : 1.5) : 0; }
    return { o, r: c.rA(o.km), com, eau: true, malus, pic: eauPeuSure(o) ? 0.75 : 0.9 };
  }).filter(Boolean);
  const choisis = [];
  const passe = (portee, cle, u) => { // u : heures de roulage → unité de la réserve (portions ou litres)
    const but = u(fin); let pos = 0;
    for (let n = 0; n < 80 && but - pos > portee + 1e-6; n++) {
      const relais = [...fixes, ...choisis].filter(x => x[cle] && u(x.r) > pos + 1e-6).sort((a, b) => a.r - b.r), pres = relais.filter(x => u(x.r) - pos <= portee);
      if (pres.length) { pos = u(pres.at(-1).r); continue; }
      const L = cand.filter(x => x[cle] && u(x.r) > pos + 1e-6 && !choisis.includes(x)), tous = L.filter(x => u(x.r) - pos <= portee), source = cle === 'eau' ? tous.filter(x => !x.com && u(x.r) - pos >= 0.3 * portee) : [], dans = source.length ? source : tous;
      // aller loin, mais sans arriver à sec : au-delà de 90 % de l'autonomie, le score redescend vite
      const note = x => { const f = (u(x.r) - pos) / portee; return (f <= x.pic ? 10 * f : 10 * x.pic - 30 * (f - x.pic)) - x.malus; };
      const y = dans.length ? dans.reduce((a, b) => note(b) > note(a) ? b : a) : L.reduce((a, b) => !a || b.r < a.r ? b : a, null);
      if (!y || (!dans.length && relais[0]?.r <= y.r)) { if (!relais.length) return; pos = u(relais[0].r); continue; }
      choisis.push(y); pos = u(y.r);
    }
  };
  if (rPor > 0) passe(pmax, 'com', h => h * rPor);
  if (cap > 0) passe(cap, 'eau', eau);
  const p = { ...PROFIL_DEFAUT, ...S().profil };
  return choisis.map(({ o }) => ({ ...osmPt(o), cand: true, min: o.type === 'commerce' ? +p.arrc || 0 : +p.arre || 0 })).sort((a, b) => a.km - b.km);
}
function calc() {
  appliquerVAuto();
  const cts = contenants();
  Moteur.regler({ ...PROFIL_DEFAUT, ...S().profil, contenants: cts });
  const C = Moteur.CONST;
  renderPris(cts);
  const pris = cts.filter(x => !(sortie.sans || []).includes(x.id) && +x.n > 0 && +x.ml > 0), plateOk = pris.some(x => typeCt(x) === 'plate');
  const pf = { ...PROFIL_DEFAUT, ...S().profil };
  const p = { vitesse: +$('v').value || 19, profil: $('c').value, pastillesParBidon: +pf.pb || 2, gParPiece: +pf.gp || 30 };
  const km = +$('km').value || 0, gilet = plateOk;
  let prof = besoinsSortie(); const cap = Moteur.capacite(pris);
  const exclus = calc.exclus || new Set(); // lieux écartés : commerces fermés une fois les pauses comptées, ou arrêts où il n'y aurait rien à faire
  { // les pauses changent les heures de passage, donc les commerces ouverts : on recommence jusqu'à ce que ça ne bouge plus
    const gB = cap ? pris.filter(x => typeCt(x) === 'energ').reduce((t, x) => t + prof.mlH * (x.ml * x.n / 1000) / cap * (+x.g || 0) / x.ml, 0) : 0, rPor = Math.max(0, C.glucidesH - gB) / p.gParPiece;
    candUtiles = [];
    for (let i = 0; i < 10; i++) {
      prof = besoinsSortie(); // les pauses décalent aussi les heures chaudes et fraîches
      const n = km ? proposerArrets(cap, prof.eau, rPor, Math.max(1, +pf.pmax || 20), exclus) : [], pareil = n.map(x => x.cle).join() === candUtiles.map(x => x.cle).join();
      candUtiles = n; const fermes = n.filter(x => !x.eau && ouvertPassage(x, tempsA(x.km)) === false); fermes.forEach(x => exclus.add(x.cle)); n.forEach(x => { const o = x.eau && lieuOsm(x.cle); if (o && eauFermee(o, tempsA(x.km))) { exclus.add(x.cle); fermes.push(x); } });
      if (pareil && !fermes.length) break;
    }
  }
  prof = besoinsSortie(); { const c = chrono(); eauPrevue = c?.roulage ? prof.eau(c.roulage) : Infinity; }
  const ch = chrono(), b = Moteur.besoins({ ...p, sud: prof, vitesse: ch ? km / (ch.roulage || ch.total) : p.vitesse, km }); // 3.87 : besoins sur le temps de roulage
  // Boisson énergétique : on suppose que tu bois chaque contenant au prorata de sa contenance
  const energ = pris.filter(x => typeCt(x) === 'energ').map(x => { const L = cap ? b.eauL * (x.ml * x.n / 1000) / cap : 0; return { x, L, g: L * 1000 * (+x.g || 0) / x.ml, doses: Math.ceil(L * 1000 / x.ml - 1e-9) }; });
  const volE = energ.reduce((t, e) => t + e.L, 0), gBoisson = energ.reduce((t, e) => t + e.g, 0), doses = energ.reduce((t, e) => t + e.doses, 0);
  const gHsolide = Math.max(0, C.glucidesH - (b.h ? gBoisson / b.h : 0)), Cs = { ...C, glucidesH: gHsolide };
  b.pieces = Math.ceil(b.h * gHsolide / p.gParPiece - 1e-9);
  // 3.17 : chaque contenant « Pastilles » a sa dose (pastilles par plein) ; les pastilles se répartissent au prorata
  const elecs = pris.filter(x => typeCt(x) === 'elec'), elecPris = elecs.length > 0;
  const sumP = elecs.reduce((t, x) => t + x.n * ppCt(x), 0), sumL = elecs.reduce((t, x) => t + x.n * x.ml / 1000, 0);
  // 3.70 : chaque contenant garde son contenu. L'eau se répartit au prorata des contenances ; les pastilles ne vont
  // que dans les contenants « Pastilles », à leur dose par plein. Si le sodium manque, on prévient sans saler l'eau plate.
  const pleins = elecs.map(x => { const L = cap ? b.eauL * (x.n * x.ml / 1000) / cap : 0; return { x, L, k: Math.ceil(L * 1000 / x.ml - 1e-9) }; });
  b.pastillesBesoin = b.pastilles;
  if (elecPris) { b.eauSaleeL = pleins.reduce((t, e) => t + e.L, 0); b.bidonsSales = pleins.reduce((t, e) => t + e.k, 0); b.pastilles = pleins.reduce((t, e) => t + e.k * ppCt(e.x), 0); }
  const saleL = elecPris ? b.eauSaleeL : 0;
  const plate = Math.max(0, b.eauL - volE - saleL);
  const ravs = [...lireRavitos(), ...osmRavitos()].filter(r => r.km < km);
  const ctx = contexte(), act = activite();
  $('calcresume').textContent = km ? `Ta sortie : ${fr(km, 0)} km en ${act.nom}, ${act.fam === 'pied' ? ecrireAllure(p.vitesse) + ' min/km' : fr(p.vitesse, act.fam === 'velo' ? 0 : 1) + ' km/h'} sur le plat${ch?.dpTot ? `, ${fr(ch.dpTot, 0)} m D+` : ''}, ${prof.nom}, départ ${$('cafdep').value || '08:00'}${ravs.length ? `, ${ravs.length} pause${ravs.length > 1 ? 's' : ''}` : ''}.` : 'Décris ta sortie pour voir ce qu\'il te faut.';
  const autoKm = cap ? cap / (prof.mlH / 1000) * (ch ? ch.moy : p.vitesse) : 0;
  const bml = fr(C.bidonL * 1000, 0);
  // 3.69 : chaque gros chiffre porte son unité et son objet ; le libellé dessous précise
  const pl = (n, s, p = s + 's') => `${n} ${n > 1 ? p : s}`;
  const figs = [
    ['key', hm(ch?.total || b.h), `durée de la sortie${ch?.arrets ? `, dont ${hm(ch.arrets)} de pauses` : ''}`],
    ['key', fr(b.eauL) + " L d'eau", 'à avoir avec toi en tout, bois à la soif'],
    ['key', pl(b.pastilles, 'pastille'), `(électrolytes), ${C.mgParPastille} mg de sodium chacune`],
    ['key', pl(b.pieces, 'portion'), `de ${fr(p.gParPiece, 0)} g de glucides, soit ${fr(b.pieces * p.gParPiece, 0)} g (${C.glucidesH} g/h${gBoisson ? `, moins ${fr(gBoisson, 0)} g bus` : ''})`],
    ...(doses ? [['key', pl(doses, 'dose'), `de boisson énergétique : ${energ.map(e => `${e.doses} pour ${esc(e.x.nom.toLowerCase())} de ${fr(e.x.ml, 0)} ml (${fr(+e.x.g || 0, 0)} g)`).join(', ')}`]] : []),
    ...(elecPris ? [['', pl(b.bidonsSales, 'plein'), `avec pastilles : ${pleins.map(e => `${e.k} × ${esc(e.x.nom.toLowerCase())} de ${fr(e.x.ml, 0)} ml, ${fr(ppCt(e.x))} pastille${ppCt(e.x) > 1 ? 's' : ''} chacun`).join(', ')}`]] : []),
    ['', gilet ? fr(plate) + ' L' : '—', "d'eau plate à boire, sans pastilles"],
    ['', fr(autoKm, 0) + ' km', `d'autonomie en eau avec tous tes contenants pleins (${fr(cap)} L)`],
    ravs.length ? ['', pl([...lireRavitos(), ...osmRavitos()].length, 'arrêt'), "prévus sur le parcours (magasins et points d'eau)"] : ['', cap ? pl(Math.max(0, Math.ceil(b.eauL / cap) - 1), 'recharge') : '—', "d'eau nécessaires en route"]
  ];
  $('out').innerHTML = figs.map(([k, v, s]) => `<div class="fig ${k}"><b>${v}</b><span>${s}</span></div>`).join('');
  const pr = planRavitos(km, ravs, p, cap, Cs, prof, pris);
  if (pr && (calc.tour || 0) < 8) { // un lieu proposé où il n'y a finalement rien à faire n'est pas un arrêt : on refait le plan sans lui
    const utiles = new Set(pr.stops.filter(s => s.cand && (s.remplir || s.manger?.n > 0)).map(s => s.cle)), vides = candUtiles.filter(x => !utiles.has(x.cle));
    if (vides.length) { vides.forEach(x => exclus.add(x.cle)); calc.exclus = exclus; calc.tour = (calc.tour || 0) + 1; try { calc(); } finally { calc.exclus = null; calc.tour = 0; } return; }
  }
  if (!elecPris) b.pastilles = 0; // 4.5 : pas de contenant « Pastilles », donc pas de pastilles à emporter
  if (pr && elecPris) b.pastilles = pr.pastilles; // 3.71 : pastilles = pleins réellement faits (départ + recharges)
  if (pr) energ.forEach(e => e.doses = pr.doses[e.x.id] || 0);
  const sale = pr ? partSalee(pr, b, prof, C, pris) : null;
  renderPlan(pr, b, prof, C, p, pris, sale, gHsolide);
  const caf = planCafeine(ch?.total || b.h);
  renderEffetTemp(prof, pr);
  dernierCalc = { b, sale, gilet, C: { ...C }, caf, p, pr, pris, energ, ch };
  $('hyp').innerHTML = [
    `Eau : ${fr(prof.mlH, 0)} ml par heure en moyenne, pour ${prof.nom} (tableau de Mon profil)${$('tmin').value === '' ? '' : `. Température calculée heure par heure : la plus basse vers 6 h, la plus haute vers 15 h`}.`,
    `Sodium : tu en perds environ ${fr(prof.naH, 0)} mg par heure. Le plan en remplace ${PART_NA * 100} %, soit ${fr(PART_NA * prof.naH, 0)} mg par heure : tout remplacer n'est pas nécessaire. Pastilles : ${fr(b.h ? b.pastilles * C.mgParPastille / b.h : 0, 0)} mg par heure (${C.mgParPastille} mg chacune)${sale?.n ? `, le reste avec ${sale.n} portion${sale.n > 1 ? 's' : ''} salée${sale.n > 1 ? 's' : ''} d'environ ${NA_SALE} mg` : ''}.`,
    `Glucides : ${C.glucidesH} g par heure, comptés en portions de ${fr(p.gParPiece, 0)} g (gel, barre, pâte de fruits…)${gBoisson ? `, moins ce qu'apporte la boisson énergétique (${fr(gBoisson / b.h, 0)} g/h, en supposant que tu bois chaque contenant au prorata de sa contenance)` : ''}.`,
    `Contenants pris : ${pris.map(x => `${x.n} × ${x.nom} de ${fr(x.ml, 0)} ml`).join(', ') || 'aucun'}, soit ${fr(cap)} L.`,
    `Temps : ${activite().fam === 'pied' ? ecrireAllure(p.vitesse) + ' min/km' : fr(p.vitesse, enVelo() ? 0 : 1) + ' km/h'} sur le plat ; ${{ velo: `100 m de montée = ${fr(+pf.mind || 5)} min de plus, la descente en rend 30 %`, pied: '100 m de D+ = 1 km de plat (km-effort), la descente ne rend rien', marche: 'règle de Naismith : 1 h de plus par 600 m de montée', ski: 'environ 350 m de montée à l\'heure' }[activite().fam]} ; vitesse sur le plat selon la durée prévue (Profil, Temps, et les bilans de tes sorties) ; eau et glucides comptés sur le temps de roulage seulement ; pauses ${fr(+pf.arrc || 0, 0)} min par commerce, ${fr(+pf.arre || 0, 0)} min par point d'eau, siestes de ${fr(+pf.sieste || 0, 0)} min. C'est une estimation.`,
    'Pastilles, bidons et gels arrondis au supérieur, par tronçon et au total : la somme des tronçons peut dépasser le total.'
  ].map(t => `<li>${esc(t)}</li>`).join('');
}
/* 4.11 (Vianney : « changer la température ne change pas le moment où je serai à sec ») : l'effet se lit sous le champ, là où on le modifie */
function renderEffetTemp(prof, pr) {
  const el = $('tempeffet'), S0 = pr?.stops[0], T = tempSortie(); el.hidden = !S0; if (!S0) return;
  const sec = S0.manque?.find(m => m.eau)?.txt.split(' : ')[0], ar = x => fr(Math.round(x / 10) * 10, 0), bas = ar(prof.bas), haut = ar(prof.haut);
  const plat = T >= 5 && T <= 35 && besoinsT(T - 5).mlH === besoinsT(T + 5).mlH;
  el.innerHTML = `<b>${bas === haut ? haut : `${bas} à ${haut}`} ml d'eau par heure.</b> ${esc(sec ? sec + '.' : S0.tient || '')}${plat ? ' Ton tableau <a href="#reglages">Sudation</a> donne la même eau autour de cette température : la changer ne modifie donc rien.' : ''}`;
}
/* 4.5 (Vianney : « je ne sais pas ce que je dois prendre ou quoi modifier ») : le sodium n'est plus un avertissement mais une consigne.
   On vise 60 % du sodium perdu, soit ~600 mg par litre bu (repère AIS : 500 à 700 mg/L en endurance), pas 100 %.
   Les pastilles gardent la dose choisie ; ce qui manque vient de portions salées, prises parmi les portions déjà prévues.
   Au-delà d'une portion salée sur deux, on propose de mettre des pastilles dans un contenant de plus. */
const PART_NA = 0.6, NA_SALE = 500; // ~40 g de bretzels ou de crackers salés : ~30 g de glucides, ~500 mg de sodium
function partSalee(pr, b, prof, C, pris) {
  const manque = b.h >= 3 ? b.h * PART_NA * prof.naH - (pris.some(x => typeCt(x) === 'elec') ? pr.pastilles * C.mgParPastille : 0) : 0;
  const veut = Math.max(0, Math.round(manque / NA_SALE)), n = Math.min(veut, Math.floor(b.pieces / 2));
  // réparties entre le départ et les achats, au prorata des portions
  const lots = pr.stops.filter(s => s.manger?.n > 0), tot = lots.reduce((t, s) => t + s.manger.n, 0); let vu = 0, mis = 0;
  lots.forEach(s => { vu += s.manger.n; const k = Math.round(n * vu / tot) - mis; s.manger.sale = k; mis += k; });
  const libres = pris.filter(x => typeCt(x) === 'plate').sort((x, y) => /poche/i.test(x.nom) - /poche/i.test(y.nom) || x.ml - y.ml);
  return { n, ct: veut > n || n * 3 > b.pieces ? libres[0] || null : null };
}
/* 3.71 : Ravito = plan à lire de haut en bas, du départ à l'arrivée, ce qu'il faut faire à chaque étape */
let nuitOuverte = null;
function renderPlan(pr, b, prof, C, p, pris, sale, gH) {
  const el = $('rplan'); if (!el) return;
  { const w = document.querySelector('#v-calcul main .wrap'), d = w?.querySelector('.hypd'); if (d && d.parentElement !== w) { const h = d.nextElementSibling; w.append(d); if (h?.matches('p.hint')) w.append(h); } }
  if (!pr) { el.innerHTML = '<p class="empty">Remplis d\'abord <a href="#sortie">Ma sortie</a>.</p>'; $('rtot').textContent = ''; return; }
  const pp = x => ppCt(x), past = n => `${nbPast(n)} pastille${n > 1 ? 's' : ''}`;
  const contenu = x => { const t = typeCt(x); return t === 'elec' ? `eau + ${past(pp(x))}${x.n > 1 ? ` par ${esc(x.nom.toLowerCase())}` : ''}` : t === 'energ' ? `boisson énergétique${+x.g ? ` (${fr(+x.g, 0)} g)` : ''}` : 'eau plate'; };
  const ct = x => `${x.n > 1 ? x.n + ' × ' : ''}${esc(x.nom)} ${fr(x.ml, 0)} ml`;
  const por = n => `${n} portion${n > 1 ? 's' : ''} de ${fr(p.gParPiece, 0)} g`, dont = m => m.sale ? `, dont ${m.sale} salée${m.sale > 1 ? 's' : ''}` : '';
  const S0 = pr.stops[0], etapes = [];
  const remplis = f => { const g = new Map(); (f || []).forEach(({ x, v }) => { const e = g.get(x.id) || { x, pleins: 0, part: 0 }; if (v >= x.ml / 1000 - 0.05) e.pleins++; else e.part += v; g.set(x.id, e); });
    return [...g.values()].map(({ x, pleins, part }) => [pleins ? `${pleins > 1 ? pleins + ' × ' : ''}${esc(x.nom)} ${fr(x.ml, 0)} ml : ${contenu(x)}` : '', part ? `${esc(x.nom)} ${fr(x.ml, 0)} ml : ${fr(part)} L seulement${typeCt(x) === 'elec' ? `, ${past(ppPlein(x, part))}` : ''}` : ''].filter(Boolean)).flat(); };
  const toutPlein = Math.abs((S0.litres || 0) - pris.reduce((t, x) => t + x.n * x.ml / 1000, 0)) < 0.05;
  const dedans = (S0.fill || []).reduce((t, { x, v }) => t + (typeCt(x) === 'elec' ? ppPlein(x, v) : 0), 0), reserve = pr.pastilles - dedans;
  const dosesRes = pris.filter(x => typeCt(x) === 'energ').map(x => [x, (pr.doses[x.id] || 0) - (S0.fill || []).filter(f => f.x.id === x.id).length]).filter(d => d[1] > 0);
  etapes.push({ titre: 'Emporte avec toi', meta: `départ ${heureA(0)}`, resume: toutPlein ? 'Tout plein' : `${fr(S0.litres || 0)} L`, lignes: [...remplis(S0.fill), reserve > 0 ? `${past(reserve)} en réserve, pour les recharges` : '', ...dosesRes.map(([x, n]) => `${n} dose${n > 1 ? 's' : ''} de boisson énergétique en réserve`), S0.manger?.n ? por(S0.manger.n) + dont(S0.manger) + (S0.manger.sale ? ' (bretzels, crackers)' : '') : ''].filter(Boolean) });
  // le rythme, le même du départ à l'arrivée
  const cad = min => min < 90 ? `${Math.max(5, Math.round(min / 5) * 5)} min` : hm(Math.round(min / 30) / 2), types = new Set(pris.map(typeCt)), arr = x => Math.round(x / 50) * 50;
  etapes.push({ titre: 'En roulant', meta: `calculé pour ${prof.nom}`, resume: '', t: -1, lignes: [
    `Bois à ta soif, ${arr(prof.haut) === arr(prof.bas) ? `environ ${fr(arr(prof.haut), 0)} ml par heure` : `environ ${fr(arr(prof.haut), 0)} ml par heure aux heures chaudes, ${fr(arr(prof.bas), 0)} aux heures fraîches`}${types.size > 1 ? ', en alternant tes contenants' : ''}.`,
    gH > 0 ? `Mange 1 portion toutes les ${cad(60 * p.gParPiece / gH)}${sale?.n > 1 ? `, une sur ${Math.max(2, Math.round(b.pieces / sale.n))} salée` : ''}.` : '',
    sale?.n === 1 ? 'Prends la portion salée à mi-parcours.' : '',
    S0.tient || '',
    $('tmin').value === '' && (calculNuit()?.total || 0) >= 1 ? 'Tu roules de nuit : remplis « Au plus froid » dans <a href="#sortie">Ma sortie</a> pour ajuster l\'eau et le sel.' : ''].filter(Boolean), pastEn: sale?.ct });
  pr.stops.slice(1, -1).forEach(s => {
    const L = [], achat = s.manger?.n || 0;
    if (s.cand && !s.remplir && !achat) return; // 3.87 : lieu proposé, rien à y faire
    const o = s.cle ? lieuOsm(s.cle) : null, infos = o ? [o.nom.replace(/ \([^)]*\)$/, '') !== o.quoi ? esc(o.nom.replace(/ \([^)]*\)$/, '')) : '', etatLieu(o), distTxt(o.ecart)].filter(Boolean).join(' · ') : s.man != null && noms[Math.round(s.km)] ? esc(noms[Math.round(s.km)]) : '';
    if (s.ferme) L.push('Sans doute fermé à ton passage.');
    if (s.remplir) L.push(...remplis(s.fill));
    else if (s.eauDispo) L.push(`Pas besoin de remplir : il te reste environ ${fr(s.reste)} L.`);
    if (achat) L.push(`Achète ${por(achat)}${dont(s.manger)}.`);
    if (s.tient) L.push(s.tient);
    if (s.resto && !L.length) L.push(`Repas assis${s.nom ? ' : ' + esc(s.nom) : ''}.`);
    if (o && s.remplir && eauPeuSure(o)) { const x = secoursEau(o), sec = pr.stops.filter(y => y.km < s.km && y.secKm).at(-1)?.secKm; L.push(`${o.type === 'cim' ? 'Lis le panneau : l\'eau est parfois non potable. ' : ''}${x ? `S'il n'y a pas d'eau : ${lienCarte(x, `${x.quoi.toLowerCase()} au km ${fr(x.km, 0)}`)} (${x.km - o.km < 1.5 ? 'tout près' : `${fr(x.km - o.km, 0)} km plus loin`}${etatLieu(x) && etatLieu(x) !== 'ouvert' ? `, ${etatLieu(x)}` : ''}).${sec && x.km > sec ? ` Tu serais à sec au km ${fr(sec, 0)}, avant d'y arriver : économise l'eau jusqu'ici.` : ''}` : 'Rien d\'autre de connu dans les 40 km suivants : garde de l\'eau en arrivant.'}`); }
    // un magasin où l'on achète à manger : l'eau gratuite la plus proche, s'il y en a une à 5 km
    if (o && s.remplir && o.type === 'commerce') { const x = (sortie.osm?.points || []).filter(x => (x.type === 'eau' || x.type === 'cim') && Math.abs(x.km - o.km) <= 5 && !eauFermee(x, tempsA(x.km)) && !(x.type === 'cim' && nuitA(tempsA(x.km)))).sort((a, b) => Math.abs(a.km - o.km) + (a.type === 'cim' ? 1 : 0) - Math.abs(b.km - o.km) - (b.type === 'cim' ? 1 : 0))[0]; if (x) L.push(`Remplir sans acheter : ${lienCarte(x, `${x.quoi.toLowerCase()} au km ${fr(x.km, 0)}`)}.`); }
    if (o) L.push(...infosLieu(o));
    const type = o && o.type === 'commerce' ? o.quoi : s.resto ? 'Resto' : s.cim ? 'Cimetière' : s.type === 'eau' ? "Point d'eau" : s.ferme ? 'Commerce fermé' : 'Magasin';
    etapes.push({ titre: `Km ${fr(s.km, 0)} · ${esc(type)}`, meta: heureA(s.t) + (infos ? ' · ' + infos : ''), s, o, resume: [s.remplir ? `Remplir ${fr(s.litres)} L` : '', achat ? `${achat} portions` : ''].filter(Boolean).join(' + ') || (s.resto ? 'Repas' : 'Pause'), lignes: L, t: s.t });
  });
  { const pf = { ...PROFIL_DEFAUT, ...S().profil }, c = chrono();
    siestesPlacees().forEach(s => { const m = s.min ?? (+pf.sieste || 0), o = (sortie.osm?.points || []).find(x => x.type === 'dodo' && x.ok && Math.abs(x.km - s.km) < 3);
      etapes.push({ titre: `Km ${fr(s.km, 0)} · ${m >= 60 ? 'Dormir' : 'Sieste'}`, meta: heureA(s.h) + (o ? ' · ' + esc(o.nom) : ''), resume: m >= 60 ? hm(m / 60) : `${fr(m, 0)} min`, lignes: [], sommeil: s.i, lieu: o, t: s.h + 0.01 }); });
    // une carte par nuit où dormir a un sens, si rien n'y est prévu
    if (sortie.osm?.points?.length && c) couchers().forEach(n => {
      const D = dodosNuit(n), d = new Date(debutSortie().getTime() + n.veille * 3600e3); etapes.push({ nuit: D.choix, autres: D.autres, titre: `Où dormir la nuit de ${d.toLocaleDateString('fr-FR', { weekday: 'long' })} ?`, meta: `À partir de ${heureA(n.cible)}, km ${fr(c.kA(n.cible), 0)}`, resume: D.choix.length ? `${D.choix.length} lieu${D.choix.length > 1 ? 'x' : ''}` : 'Rien trouvé', lignes: [], t: n.cible - 0.02 }); });
    const mil = etapes.splice(1).sort((x, y) => x.t - y.t); etapes.push(...mil); }
  const fin = pr.stops.at(-1);
  etapes.push({ titre: `Arrivée · km ${fr(fin.km, 0)}`, meta: heureA(fin.t), resume: '', lignes: [] });
  const alerte = s => (s?.manque || []).map(m => `<div class="warn rmanque"><b>${esc(m.txt)}</b>${choixManque(s, m)}</div>`).join('');
  const boutons = e => { const { s, o } = e; if (!s) return '';
    if (s.man != null) return '<div class="ract"><button type="button" class="ghost small" data-act="modifier">Modifier</button><button type="button" class="ghost small" data-act="retirer">Retirer</button></div>';
    if (!o) return '';
    const V = chgCle === s.cle ? voisins(s) : null;
    return `<div class="ract">${s.cand ? '<button type="button" class="small" data-act="garder">Garder</button>' : ''}${s.resto ? '' : `<button type="button" class="ghost small" data-act="changer" aria-expanded="${!!V}">Changer</button>`}<button type="button" class="ghost small" data-act="retirer">Retirer</button></div>` +
      (V ? `<div class="rvois">${V.map(v => ligneLieu(v, 'data-prendre')).join('') || '<p class="empty">Aucun autre lieu à moins de 25 km.</p>'}</div>` : ''); };
  el.innerHTML = etapes.map((e, i) => {
    if (e.nuit) return `<details class="vignette rvig nuit" data-n="nuit${i}"${nuitOuverte === 'nuit' + i ? ' open' : ''}><summary><b>${e.titre}<small>${e.meta}</small></b><span>${e.resume}</span></summary>${e.nuit.length ? choixDodo() + (e.nuit.some(o => !/^(Abri|Refuge|Camping)$/.test(o.quoi)) ? '<p class="hint">Tu arrives en pleine nuit : appelle dans la journée pour réserver et savoir comment entrer.</p>' : '') + e.nuit.map(ligneDodo).join('') + autresLieux(e.autres, 'data-dormir') : '<p class="empty">Rien trouvé près de ta position à ce moment-là.</p>'}</details>`;
    if (e.sommeil != null) return `<details class="vignette rvig" open><summary><b>${e.titre}<small>${e.meta}</small></b><span>${e.resume}</span></summary>${e.lieu ? `<p>${infosLieu(e.lieu).join('<br>')}</p>` : ''}<div class="ract"><button type="button" class="ghost small" data-sommeil="${e.sommeil}">Retirer</button></div></details>`;
    if (!e.lignes.length && !e.s) return `<div class="vignette rvig fin"><div class="rfin"><b>${e.titre}<small>${e.meta}</small></b></div></div>`;
    const id = e.s?.cle ? ` data-cle="${esc(e.s.cle)}"` : e.s?.man != null ? ` data-man="${e.s.man}"` : '';
    return `<details class="vignette rvig${e.s?.cand ? ' propose' : ''}"${id} open><summary><b>${e.titre}<small>${e.meta}</small></b><span>${esc(e.resume)}</span></summary>${e.lignes.length ? `<ul class="rl">${e.lignes.map(l => `<li>${l}</li>`).join('')}</ul>` : ''}${e.pastEn ? `<div class="ract rsel"><span>Envie de manger moins salé ?</span><button type="button" class="ghost small" data-pasten="${esc(e.pastEn.id)}">Mettre aussi des pastilles : ${esc(e.pastEn.nom)}</button></div>` : ''}${boutons(e)}</details>` + alerte(e.s || (i === 1 ? S0 : null));
  }).join('');
  $('rtot').textContent = `En tout : ${hm(chrono()?.total || b.h)} de sortie · ${fr(b.eauL)} L d'eau à avoir avec toi · ${past(b.pastilles)} · ${por(b.pieces)}.`;
}
/* ---------- Eau et nourriture : générées depuis le calcul, affichées dans la checklist ---------- */
let dernierCalc = null;
function aEmporter() {
  if (!dernierCalc) return [];
  const { b, C, caf, pris, sale } = dernierCalc, L = [];
  // 3.60 : ce qui est déjà dans les contenants au départ, puis la réserve à emporter, sans calcul à faire
  const past = n => `${nbPast(n)} pastille${n > 1 ? 's' : ''} (électrolytes)`;
  let dansCt = 0, dosesDep = {};
  pris.forEach(x => {
    const t = typeCt(x), base = `${x.n} × ${x.nom} de ${fr(x.ml, 0)} ml`;
    if (t === 'elec') { const k = ppCt(x); dansCt += x.n * k; L.push(['bm-ct-' + x.id, `${base}, ${past(k)}${x.n > 1 ? ` par ${x.nom.toLowerCase()}` : ''}`]); }
    else if (t === 'energ') { const e = (dernierCalc.energ || []).find(y => y.x.id === x.id), dep = e?.doses ? Math.min(e.doses, x.n) : 0; dosesDep[x.id] = dep; L.push(['bm-ct-' + x.id, `${base} de boisson énergétique${+x.g ? ` (${fr(+x.g, 0)} g de glucides par plein)` : ''}`]); }
    else L.push(['bm-ct-' + x.id, `${base} d'eau plate`]);
  });
  (dernierCalc.energ || []).forEach(e => { const r = (e.doses || 0) - (dosesDep[e.x.id] || 0); if (r > 0) L.push(['bm-energ-' + e.x.id, `+ ${r} dose${r > 1 ? 's' : ''} de boisson énergétique en réserve (${fr(+e.x.g || 0, 0)} g, pour ${e.x.nom.toLowerCase()} de ${fr(e.x.ml, 0)} ml)`]); });
  if (b.pastilles) { const r = Math.max(0, b.pastilles - dansCt); if (r > 0) L.push(['bm-pastilles', dansCt ? `+ ${past(r)} en réserve, dans le tube (${nbPast(b.pastilles)} en tout)` : `${past(b.pastilles)}, dans le tube`]); }
  const { pr } = dernierCalc, sel0 = pr?.stops[0].manger?.sale || 0, selD = sel0 ? `, dont ${sel0} salée${sel0 > 1 ? 's' : ''} (bretzels, crackers)` : '';
  const g = dernierCalc.p.gParPiece, por = n => `${n} portion${n > 1 ? 's' : ''} de ${fr(g, 0)} g de glucides (${fr(n * g, 0)} g)`;
  // 3.67 : au départ, puis ce qu'on achète en route et où, puis le total
  if (b.pieces) { const ach = pr?.achats || [], nA = ach.reduce((t, x) => t + x.n, 0);
    if (nA) { L.push(['bm-gels', `${por(pr.depart)} au départ${selD}`]); L.push(['bm-gels-route', `+ ${nA} portion${nA > 1 ? 's' : ''} à acheter en route : ${ach.map(x => `${x.n} au km ${fr(x.km, 0)}`).join(', ')} (${pr.depart + nA} en tout)`]); }
    else L.push(['bm-gels', por(pr?.depart ?? b.pieces) + selD]); }
  if (caf) L.push(['bm-cafeine', `${caf.pieces} prise${caf.pieces > 1 ? 's' : ''} de ${caf.nom} (${caf.mg} mg chacune)`]);
  if (b.h > 8) L.push(['bm-secours', '3-4 portions de secours sans caféine'], ...(sale?.n ? [] : [['bm-sale', '1 aliment salé (crackers, bretzels)']]), ['bm-poudre', 'Boisson glucidique en poudre (secours)'], ['bm-eau', 'Points d’eau repérés sur la trace'], ['bm-commerces', 'Liste des commerces avec horaires']);
  return L.map(([id, nom]) => ({ id, nom, html: esc(nom).replace(/^(\+ )?(\d+)/, '$1<b class="qte">$2</b>') }));
}
/* ---------- Caféine : plan de prises.
   Repères : EFSA 2015 (200 mg ou ~3 mg/kg par prise, 400 mg/24 h pour un adulte en bonne santé, 100 mg proche du coucher peut gêner le sommeil) ;
   ISSN 2021 (effet dès 2-3 mg/kg, à tester à l'entraînement). ---------- */
function planCafeine(h) {
  { const k = $('cafout').closest('.rcard'); if (k) k.hidden = !$('cafon').checked; } // 3.88 : caféine masquée tant qu'elle n'est pas prévue
  const p = { ...PROFIL_DEFAUT, ...S().profil }, out = $('cafout');
  if (!$('cafon').checked) { out.innerHTML = '<p class="hint">Pas de caféine prévue. Coche « Caféine prévue » dans <a href="#checklist" class="vers-sortie">Ma sortie</a> pour placer les prises.</p>'; return null; }
  const mg = +p.cafmg || 100, inter = Math.max(1, +p.cafint || 4), debut = Math.max(0, +p.cafdebut || 0), max = +p.cafmax || 0;
  const [hh, mm] = ($('cafdep').value || '08:00').split(':').map(Number), dep = hh + (mm || 0) / 60;
  const siestes = siestesPlacees().map(s => s.h);
  const nuit = t => { const l = (dep + t) % 24; return l >= 21 || l < 6; };
  // créneaux possibles : toutes les « inter » heures après « debut », jamais dans les 2 h avant une sieste, ni dans la dernière heure
  const cand = [];
  for (let t = debut; t < h - 1; t += 0.5) {
    if (siestes.some(s => t > s - 2 && t <= s)) continue;
    cand.push(t);
  }
  // on garde d'abord les créneaux de nuit, en respectant l'écart minimum et la limite totale
  const nmax = max ? Math.floor(max / mg) : 99, prises = [];
  const libre = t => prises.every(x => Math.abs(x - t) >= inter - 1e-9);
  for (const t of cand.filter(nuit)) if (prises.length < nmax && libre(t)) prises.push(t);
  for (const t of cand) if (prises.length < nmax && libre(t)) prises.push(t);
  prises.sort((x, y) => x - y);
  const poids = +p.pcy || 0, total = prises.length * mg;
  const nom = (p.cafnom || '').trim() || (CAF_TYPES.find(x => x[0] === p.caftype)?.[1] || 'produit caféiné').replace(/ \d+ mg$/, '').toLowerCase();
  const alertes = [];
  if (p.cafhab === 'non') alertes.push("Tu ne consommes pas de caféine : l'effet sera fort, mais palpitations, troubles digestifs ou anxiété sont possibles. Teste une prise lors d'une sortie longue de nuit avant la course, jamais pour la première fois le jour J.");
  if (poids && mg > 3 * poids) alertes.push(`Une prise (${mg} mg) dépasse 3 mg par kg de ton poids (${fr(3 * poids, 0)} mg) : c'est plus que le repère de l'EFSA pour une prise.`);
  if (!poids) alertes.push('Renseigne ton poids dans Profil pour vérifier la dose par prise (repère : 3 mg/kg).');
  if (total > 400) alertes.push(`${total} mg en tout : au-delà des 400 mg par 24 h que l'EFSA juge sans risque pour un adulte au quotidien. Sur une épreuve de plus de 24 h, regarde le total par tranche de 24 h.`);
  out.innerHTML = (prises.length
    ? `<div class="grid"><div class="fig key"><b>${prises.length}</b><span>prise${prises.length > 1 ? 's' : ''} de ${mg} mg (${esc(nom)}) à emporter, soit ${total} mg</span></div></div>
       <div class="scroll"><table><thead><tr><th>Prise</th><th>Heure</th><th></th></tr></thead><tbody>${prises.map((t, i) => `<tr><td>${i + 1}</td><td>${heureA(t)}</td><td>${nuit(t) ? 'nuit' : ''}</td></tr>`).join('')}</tbody></table></div>`
    : `<p class="empty">Aucune prise : la sortie est plus courte que ${debut} h, ou les siestes et l'écart minimum ne laissent pas de créneau.</p>`) +
    alertes.map(t => `<div class="warn">${esc(t)}</div>`).join('') +
    `<p class="hint">Plan : rien les ${debut} premières heures, puis une prise au plus toutes les ${fr(inter)} h, la nuit en priorité, jamais dans les 2 h avant une micro-sieste. Repères : <a href="https://www.efsa.europa.eu/en/topics/topic/caffeine">EFSA</a> (200 mg ou environ 3 mg/kg par prise, 400 mg par 24 h, et 100 mg peuvent déjà gêner le sommeil) et <a href="https://pmc.ncbi.nlm.nih.gov/articles/PMC7777221/">ISSN 2021</a> (effet dès 2 à 3 mg/kg, à tester à l'entraînement). Produit à choisir dans <a href="#reglages">Profil</a>.</p>`;
  return prises.length ? { pieces: prises.length, nom, mg } : null;
}

$('gpx').addEventListener('change', async e => { const f = e.target.files?.[0]; if (f) await importerGpx(f); e.target.value = ''; }); // vidé : le même fichier peut être rechoisi
$('gpxnouv').addEventListener('click', () => $('gpx').click());
/* ---------- Trace d'origine gardée telle quelle (IndexedDB : trop grosse pour localStorage), pour l'export GPS ---------- */
const IDB = {
  ouvrir() { return this.p ||= new Promise((ok, ko) => { const r = indexedDB.open('vialtra', 1); r.onupgradeneeded = () => r.result.createObjectStore('f'); r.onsuccess = () => ok(r.result); r.onerror = () => ko(r.error); }); },
  async set(k, v) { const db = await this.ouvrir(); return new Promise((ok, ko) => { const t = db.transaction('f', 'readwrite'); t.objectStore('f').put(v, k); t.oncomplete = ok; t.onerror = () => ko(t.error); }); },
  async get(k) { const db = await this.ouvrir(); return new Promise((ok, ko) => { const r = db.transaction('f').objectStore('f').get(k); r.onsuccess = () => ok(r.result); r.onerror = () => ko(r.error); }); }
};
// symboles reconnus par Garmin (et lus par la plupart des compteurs)
const SYM = { eau: ['Eau', 'Drinking Water'], cim: ['Eau cimetière', 'Drinking Water'], commerce: ['Commerce', 'Convenience Store'], resto: ['Resto', 'Restaurant'], dodo: ['Dodo', 'Lodging'], manuel: ['Pause', 'Flag, Blue'], sieste: ['Sieste', 'Lodging'] };
function pointsExport() {
  const g = sortie.gpx; if (!g) return [];
  const pris = new Set(candUtiles.map(x => x.cle)); // 3.98 : seulement les arrêts du plan
  const L = (sortie.osm?.points || []).filter(o => o.ok && (o.garde || o.type === 'resto' || o.type === 'dodo' || pris.has(cleO(o)))).map(o => ({ km: o.km, cle: o.type, desc: [o.nom, o.oh && !o.h24 ? 'horaires : ' + o.oh : '', o.h24 ? 'ouvert 24 h/24' : '', o.tel].filter(Boolean).join(' · '), lat: o.lat, lon: o.lon }));
  lireRavitos().forEach(r => { if (!noms[Math.round(r.km)] && !L.some(x => Math.abs(x.km - r.km) < 0.5)) L.push({ km: r.km, cle: r.eau ? 'eau' : 'manuel', desc: r.eau ? "Point d'eau prévu" : 'Arrêt prévu' }); });
  siestesPlacees().forEach(s => { if (!L.some(x => x.cle === 'dodo' && Math.abs(x.km - s.km) < 3)) L.push({ km: s.km, cle: 'sieste', desc: 'Sieste prévue' }); });
  return L.map(p => { const pos = p.lat != null ? p : posA(g, p.km); const [court, sym] = SYM[p.cle] || SYM.manuel; return { ...p, lat: pos.lat, lon: pos.lon, nom: `${court} km ${Math.round(p.km)}`, sym }; }).sort((a, b) => a.km - b.km);
}
const xml = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
async function exporterGpx() {
  const out = $('gpxexpinfo');
  let texte = null; try { texte = await IDB.get('gpx'); } catch (e) {}
  if (!texte) { out.textContent = "La trace d'origine n'est plus en mémoire : réimporte ton fichier GPX dans Ma sortie, puis exporte."; return; }
  const P = pointsExport();
  const wpts = P.map(p => `<wpt lat="${p.lat.toFixed(6)}" lon="${p.lon.toFixed(6)}"><name>${xml(p.nom)}</name><desc>${xml(p.desc)}</desc><sym>${xml(p.sym)}</sym><type>${xml(p.sym)}</type></wpt>`).join('\n');
  // on insère les points avant la première trace ou route, sans toucher au reste du fichier
  const i = texte.search(/<(trk|rte)[\s>]/);
  const res = i < 0 ? texte.replace(/<\/gpx>\s*$/, wpts + '\n</gpx>') : texte.slice(0, i) + wpts + '\n' + texte.slice(i);
  const nom = (sortie.gpx.nom || 'trace.gpx').replace(/\.gpx$/i, '') + '-vialtra.gpx';
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([res], { type: 'application/gpx+xml' })); a.download = nom; document.body.append(a); a.click(); a.remove();
  out.innerHTML = `${esc(nom)} : ta trace d'origine intacte + ${P.length} point${P.length > 1 ? 's' : ''}.` + (P.length > 100 ? ' <b class="alerte">Plus de 100 points : certains compteurs n\'en gardent qu\'une partie (souvent 100 à 200 par parcours).</b>' : '');
}
function renderExport() {
  const el = $('gpxexp'); if (!el) return;
  el.hidden = !sortie.gpx; if (!sortie.gpx) return;
  const P = pointsExport(), n = k => P.filter(p => p.cle === k).length;
  $('gpxexpres').textContent = P.length ? `${P.length} point${P.length > 1 ? 's' : ''} ajouté${P.length > 1 ? 's' : ''} à ta trace : ${[['eau', "pt d'eau"], ['cim', 'cimetière'], ['commerce', 'commerce'], ['resto', 'resto'], ['dodo', 'dodo'], ['sieste', 'sieste'], ['manuel', 'arrêt saisi']].filter(([k]) => n(k)).map(([k, t]) => `${n(k)} ${t}`).join(', ')}.` : 'Aucun arrêt prévu : seule ta trace sera exportée.';
}
document.addEventListener('click', e => { if (e.target.id === 'gpxexpgo') exporterGpx(); });
/* 4.13 (Vianney) : une trace déjà là se remplace par « Nouvelle trace », annulable. Si la sortie en cours est finie, c'est la suivante :
   date, arrêts et checklist repartent de zéro, comme avec « Nouvelle sortie ». */
function photoSortie() {
  const a = [localStorage.getItem(SORTIE_KEY), localStorage.getItem(CALC_KEY), JSON.stringify(S().coches)], trace = IDB.get('gpx').catch(() => null);
  const undo = async () => {
    try { const t = await trace; if (t) await IDB.set('gpx', t); } catch (e) {}
    try { localStorage.setItem(SORTIE_KEY, a[0]); if (a[1]) localStorage.setItem(CALC_KEY, a[1]); } catch (e) {}
    Store.set('coches', JSON.parse(a[2] || '{}')); location.reload();
  };
  undo.pret = trace; return undo;
}
const sortieFinie = () => { const c = sortie.remplie && chrono(); return !!c && finPrevue({ date: $('sdate').value || today(), dep: $('cafdep').value, prev: { hTot: c.total } }) < Date.now(); };
async function importerGpx(f) {
  const undo = photoSortie(), avait = !!sortie.gpx, valide = sortie.valide;
  try {
    const texte = await f.text(), r = Moteur.lireGpx(texte), finie = sortieFinie();
    await undo.pret; // l'ancienne trace est lue avant d'être écrasée
    if (finie) viderSortie();
    IDB.set('gpx', texte).catch(() => {});
    $('km').value = Math.round(r.totalKm);
    noms = {}; r.ravitos.forEach(w => noms[Math.round(w.km)] = w.nom);
    // arrêts du fichier + ceux saisis à la main avant d'avoir une trace ; une nouvelle trace remplace les arrêts de l'ancienne
    { const main = sortie.gpx ? [] : lireRavitos().filter(x => x.km < r.totalKm);
      ecrireRavitos([...r.ravitos.map(w => ({ km: Math.round(w.km), eau: EAU_SEULE.test(w.nom) })), ...main].sort((a, b) => a.km - b.km)); if (sortie.gpx) ecrireSiestes([]); chgCle = null; }
    const n = r.ravitos.length;
    sortie.gpx = { nom: f.name, km: r.totalKm, dplus: r.avecAlt ? r.dplus : null, pts: r.pts }; if (r.avecAlt) $('dplus').value = r.dplus; sortie.osm = null; sortie.remplie = true; memoSortie();
    const pts = n ? ` ${n} point${n > 1 ? 's' : ''} de passage repris.` : '';
    if (finie) toast(`Nouvelle sortie : vérifie la date.${pts}`, undo); else if (avait) toast(`Trace remplacée.${pts}`, undo); else if (n) toast(pts.trim());
    majPlan(); chercherOsm();
    return;
  } catch (err) { sortie.valide = valide; memoSortie(); majValide(); toast('Fichier illisible : ' + err.message); }
  calc(); memoCalc(); renderChecklist();
}

$('slieu').addEventListener('click', () => {
  if (!navigator.geolocation) return toast('Position indisponible sur cet appareil.');
  navigator.geolocation.getCurrentPosition(p => { sortie.lieu = { lat: +p.coords.latitude.toFixed(3), lon: +p.coords.longitude.toFixed(3), nom: 'ta position' }; memoSortie(); renderChecklist(); toast('Position enregistrée pour le calcul de la nuit.'); },
    () => toast('Position refusée ou indisponible : calcul pour le centre de la France.'), { timeout: 10000 });
});
/* ---------- Modèle de temps. La vitesse saisie est celle du plat, sans fatigue.
   - montée : 100 m de D+ coûtent « kmd » km de plat (1,5 par défaut, à calibrer) ;
   - descente : rend 30 % de ce coût, sans jamais rouler à plus de 1,67 fois la vitesse du plat sur un tronçon ;
   - fatigue : la vitesse baisse de « fat » % toutes les 12 h, linéairement (5 % par défaut, estimation prudente, pas une loi) ;
   - arrêts : minutes par commerce et par point d'eau, et durée des micro-siestes. ---------- */
const traceActive = km => sortie.gpx && Math.abs(sortie.gpx.km - km) < 1 && sortie.gpx.dplus ? sortie.gpx : null;
function cumulA(g, k, j) {
  const P = g.pts; if (k <= P[0][2]) return 0;
  for (let i = 1; i < P.length; i++) if (P[i][2] >= k) { const a = P[i - 1], b = P[i], f = (k - a[2]) / ((b[2] - a[2]) || 1); return (a[j] || 0) + f * ((b[j] || 0) - (a[j] || 0)); }
  return P.at(-1)[j] || 0;
}
const dplusA = (g, k) => cumulA(g, k, 3);
function tempsRoulage(km, v, dpTot, pr, g, fat) {
  // temps de roulage seul (sans arrêts) : sert au calibrage
  return chronoBrut(km, v, dpTot, pr, g, fat, [], []).roulage;
}
function chronoBrut(km, v, dpTot, pr, g, fat, stops, siestes, petits = 0) {
  const kmd = +pr.kmd || 0, pas = Math.min(0.5, km / 50 || 0.5), K = [0], T = [0], R = [0];
  const ech = g && g.dplus ? dpTot / g.dplus : 1;
  const dpA = k => g ? cumulA(g, k, 3) * ech : dpTot * k / km, dmA = k => g ? cumulA(g, k, 4) * ech : dpTot * k / km;
  let t = 0, roulage = 0, arrets = 0, si = 0, st = 0;
  const ss = [...siestes].sort((a, b) => a.h - b.h), so = [...stops].sort((a, b) => a.km - b.km);
  for (let k = 0; k < km - 1e-9;) {
    const k2 = Math.min(km, k + pas), dk = k2 - k, dp = dpA(k2) - dpA(k), dm = dmA(k2) - dmA(k);
    const eff = Math.max(0.6 * dk, dk + kmd * dp / 100 - (pr.desc ?? 0.3) * kmd * dm / 100);
    const dt = eff / (v * Math.max(0.5, 1 - (fat / 100) * roulage / 12));
    const dpa = dt * petits / 60; t += dt + dpa; arrets += dpa; roulage += dt; k = k2; K.push(k); T.push(t); R.push(roulage); const avant = t;
    while (st < so.length && so[st].km <= k) { t += so[st].min / 60; arrets += so[st].min / 60; st++; }
    while (si < ss.length && ss[si].h <= t) { t += ss[si].min / 60; arrets += ss[si].min / 60; si++; }
    if (t > avant) { K.push(k); T.push(t); R.push(roulage); } // on repart du même km, plus tard
  }
  return { K, T, R, total: t, roulage, arrets };
}
let chronoMemo = { cle: '', r: null };
function chrono() {
  const km = +$('km').value || 0, v = +$('v').value || activite().v, pr = prTemps({ ...PROFIL_DEFAUT, ...S().profil }, v);
  const g = traceActive(km), dpTot = +$('dplus').value || 0, fat = enVelo() ? 0 : +pr.fat || 0;
  const ravs = km ? [...lireRavitos(), ...osmRavitos()].filter(r => r.km > 0 && r.km < km) : [];
  const som = lireSiestes(), minS = s => s.min ?? (+pr.sieste || 0);
  const stops = [...ravs, ...som.filter(s => s.km && s.km < km).map(s => ({ km: s.km, min: minS(s) }))].map(r => ({ km: r.km, min: r.min ?? (r.eau ? +pr.arre || 0 : +pr.arrc || 0) }));
  const siestes = som.filter(s => s.h).map(s => ({ h: s.h, min: minS(s) }));
  const petits = $('parr').value === '' ? 5 : Math.max(0, +$('parr').value || 0);
  const cle = JSON.stringify([km, v, dpTot, g?.km, g?.dplus, pr.kmd, pr.desc, fat, pr.arrc, pr.arre, pr.sieste, stops, siestes, petits]);
  if (chronoMemo.cle === cle) return chronoMemo.r;
  let r = null;
  if (km) {
    const c = chronoBrut(km, v, dpTot, pr, g, fat, stops, siestes, petits);
    const lireA = V => k => { const j = c.K.findIndex(x => x >= k), i = j < 0 ? c.K.length - 1 : Math.max(1, j); const f = (k - c.K[i - 1]) / ((c.K[i] - c.K[i - 1]) || 1); return V[i - 1] + Math.max(0, Math.min(1, f)) * (V[i] - V[i - 1]); };
    const tA = lireA(c.T), rA = lireA(c.R);
    const kDeR = r => { const i = c.R.findIndex(x => x >= r); if (i < 0) return km; if (i < 1) return 0; const f = (r - c.R[i - 1]) / ((c.R[i] - c.R[i - 1]) || 1); return c.K[i - 1] + f * (c.K[i] - c.K[i - 1]); };
    const kA = t => { if (t >= c.T.at(-1)) return km; let i = c.T.findIndex(x => x >= t); if (i < 1) return 0; const f = (t - c.T[i - 1]) / ((c.T[i] - c.T[i - 1]) || 1); return c.K[i - 1] + f * (c.K[i] - c.K[i - 1]); };
    r = { ...c, tA, rA, kDeR, kA, km, v, dpTot, moy: km / c.total, siestes: som.length };
  }
  chronoMemo = { cle, r }; return r;
}
function tempsA(k) { return chrono()?.tA(k) ?? 0; }
// 4.1 : de 24 h avant le départ à 24 h après l'arrivée estimée, période lue au lancement par index.html pour ne pas jouer l'animation
function memoEnRoute(h) {
  const dep = debutSortie().getTime(), de = dep - 864e5, a = dep + h * 3600e3 + 864e5;
  try { if (h > 0) localStorage.setItem('vialtra:enroute', JSON.stringify([de, a])); else localStorage.removeItem('vialtra:enroute'); } catch (e) {}
}
function renderTemps(c) {
  // 3.84 (piste A) : résumé de la sortie en tête de Ma sortie, à la place de l'estimation en mini-tuiles
  const el = $('tempsinfo'); if (!el) return;
  const km = +$('km').value || 0;
  const prete = !!(c && km && sortie.remplie); memoEnRoute(prete ? c.total : 0);
  if (!prete) { el.innerHTML = `<div class="sres vide"><b>Commence par le parcours</b><span>Charge une trace GPX ou indique la distance : l'appli calcule l'heure d'arrivée.</span></div>`; return; }
  const deb = debutSortie(), fin = new Date(deb.getTime() + c.total * 3600e3), h2 = d => `${String(d.getHours()).padStart(2, '0')} h ${String(d.getMinutes()).padStart(2, '0')}`;
  const jour = d => d.toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' }), autreJour = fin.toDateString() !== deb.toDateString();
  const dp = +$('dplus').value || 0, t = $('temp').value, N = nuitDer, an = activite().nom;
  const sous = N?.total ? `dont ${hm(N.total).replace(' h 00', ' h')} de nuit` : c.arrets ? `dont ${hm(c.arrets)} de pauses` : 'sans nuit';
  el.innerHTML = `<div class="sres"><span class="sr1">${esc(an.charAt(0).toUpperCase() + an.slice(1))} · ${jour(deb)}</span>
    <div class="sr2"><b>${fr(km, 0)} km</b><span>${[dp ? fr(dp, 0) + ' m D+' : '', t !== '' ? fr(t) + ' °C' : ''].filter(Boolean).join(' · ')}</span></div>
    <div class="sr3"><div><b>${h2(deb)}</b><span>départ</span></div><div><b>${h2(fin)}</b><span>arrivée${autreJour ? ' ' + jour(fin) : ''}</span></div><div><b>${hm(c.total).replace(' h 00', ' h')}</b><span>${sous}</span></div></div></div>`;
}

/* ---------- Calibrage : à partir d'une sortie passée horodatée, la vitesse sur le plat qui redonne ton temps de roulage réel ---------- */
/* 3.82 : import de sorties passées (Strava, Komoot…), plusieurs fichiers d'un coup, doublons détectés,
   fichiers sans heures refusés, heures sans doute fictives (vitesse trop régulière) signalées et non comptées d'office. */
function regulariteGpx(txt) {
  // coefficient de variation de la vitesse par tranches d'environ 1 min ; une trace planifiée est quasi constante
  const doc = new DOMParser().parseFromString(txt, 'application/xml'), P = [...doc.querySelectorAll('trkpt')].map(p => ({ la: +p.getAttribute('lat'), lo: +p.getAttribute('lon'), t: Date.parse(p.querySelector('time')?.textContent || '') })).filter(p => p.t);
  const R = 6371, d = (a, b) => { const r = Math.PI / 180, x = (b.lo - a.lo) * r * Math.cos((a.la + b.la) * r / 2), y = (b.la - a.la) * r; return R * Math.hypot(x, y); };
  const V = []; let km = 0, t0 = P[0]?.t;
  for (let i = 1; i < P.length; i++) { km += d(P[i - 1], P[i]); const dt = (P[i].t - t0) / 3600e3; if (dt >= 1 / 60) { const v = km / dt; if (v > 3 && v < 90) V.push(v); km = 0; t0 = P[i].t; } }
  if (V.length < 10) return { cv: 1, debut: P[0]?.t };
  const m = V.reduce((s, v) => s + v, 0) / V.length, sd = Math.sqrt(V.reduce((s, v) => s + (v - m) ** 2, 0) / V.length);
  return { cv: sd / m, debut: P[0]?.t };
}
$('calgpx').multiple = true;
$('calgpx').addEventListener('change', async e => {
  const fs = [...(e.target.files || [])]; if (!fs.length) return; const out = $('calinfo'), vv = veloCourant();
  if (!vv) { out.textContent = 'Choisis d\'abord un vélo dans Profil.'; e.target.value = ''; return; }
  const pr = { ...PROFIL_DEFAUT, ...S().profil }, H = [...(S().hist || [])], ok = [], deja = [], refus = [], douteux = [];
  for (const f of fs) {
    try {
      const txt = await f.text(), r = Moteur.lireGpx(txt), nom = f.name.replace(/\.gpx$/i, '');
      if (!r.mouvH) { refus.push(`${nom} : pas d'heures de passage (trace planifiée)`); continue; }
      const rg = regulariteGpx(txt), debut = rg.debut ? new Date(rg.debut).toISOString() : null, date = debut ? debut.slice(0, 10) : today();
      const pareil = H.find(x => Math.abs((x.km || 0) - r.totalKm) <= Math.max(2, 0.05 * r.totalKm) && (x.debut && debut ? Math.abs(Date.parse(x.debut) - Date.parse(debut)) < 20 * 60e3 : x.date === date));
      if (pareil) { deja.push(nom); continue; }
      const g = { pts: r.pts, dplus: r.dplus, km: r.totalKm };
      let lo = 1, hi = 60; for (let n = 0; n < 30; n++) { const m = (lo + hi) / 2; if (tempsRoulage(r.totalKm, m, r.dplus, prTemps(pr, m), g, 0) > r.mouvH) lo = m; else hi = m; }
      const fictif = rg.cv < 0.06; if (fictif) douteux.push(nom);
      H.push({ id: uid(), src: 'gpx', nom, date, debut, act: sortie.terrain, velo: vv.id, km: Math.round(r.totalKm), dp: Math.round(r.dplus), fictif,
        bilan: { moy: Math.round(r.totalKm / r.mouvH * 10) / 10, km: Math.round(r.totalKm), h: Math.round(r.mouvH * 100) / 100, vPlat: Math.round(lo * 10) / 10, ign: fictif, groupe: false } });
      ok.push(nom);
    } catch (err) { refus.push(`${f.name} : illisible`); }
  }
  if (ok.length) Store.set('hist', H);
  out.innerHTML = [ok.length ? `${ok.length} sortie${ok.length > 1 ? 's' : ''} ajoutée${ok.length > 1 ? 's' : ''}.` : '', deja.length ? `${deja.length} déjà présente${deja.length > 1 ? 's' : ''}.` : '',
    douteux.length ? `Heures sans doute fictives (vitesse trop régulière), non comptées : ${douteux.map(esc).join(', ')}.` : '', refus.length ? `Refusée${refus.length > 1 ? 's' : ''} : ${refus.map(esc).join(' ; ')}.` : ''].filter(Boolean).join('<br>');
  e.target.value = '';
});
document.addEventListener('click', e => { if (e.target.id === 'calok') { $('v').value = e.target.dataset.v; memoCalc(); calc(); renderChecklist(); toast(`Vitesse sur le plat : ${fr(+e.target.dataset.v)} km/h.`); } });
/* ---------- Points d'eau et commerces près de la trace (OpenStreetMap, API Overpass) ---------- */
const OSM_TYPES = [
  ['dodo', t => t.tourism === 'hotel' || t.tourism === 'motel', 'Hôtel'],
  ['dodo', t => t.tourism === 'guest_house', "Chambre d'hôtes"],
  ['dodo', t => t.tourism === 'hostel', 'Auberge de jeunesse'],
  ['dodo', t => t.tourism === 'chalet' || t.tourism === 'apartment', 'Gîte'],
  ['dodo', t => t.tourism === 'camp_site', 'Camping'],
  ['dodo', t => t.tourism === 'alpine_hut' || t.tourism === 'wilderness_hut', 'Refuge'],
  ['dodo', t => t.amenity === 'shelter' && t.shelter_type !== 'public_transport', 'Abri'],
  ['resto', t => t.amenity === 'restaurant', 'Restaurant'],
  ['resto', t => t.amenity === 'fast_food', 'Restauration rapide'],
  ['resto', t => t.amenity === 'cafe' || t.amenity === 'bar', 'Café'],
  ['cim', t => (t.landuse === 'cemetery' || t.amenity === 'grave_yard') && t.drinking_water !== 'no', 'Cimetière'],
  ['eau', t => (t.amenity === 'drinking_water' || t.amenity === 'water_point' || t.man_made === 'water_tap' || t.amenity === 'fountain') && t.drinking_water !== 'no' && !/^(private|no)$/.test(t.access || ''), 'Point d\'eau'],
  ['commerce', t => t.shop === 'bakery', 'Boulangerie'],
  ['commerce', t => t.shop === 'supermarket', 'Supermarché'],
  ['commerce', t => t.shop === 'convenience' || t.shop === 'general', 'Supérette'],
  ['commerce', t => t.amenity === 'fuel', 'Station-service']
];
function requeteOsm(pts) {
  const poly = pts.map(p => `${p[0]},${p[1]}`).join(','), a = `(around:1000,${poly})`, r = `(around:500,${poly})`, b = `(around:1500,${poly})`; // 4.8 (Vianney) : eau et commerces à 1 km au plus de la trace ; restos 500 m ; dormir 1,5 km
  return `[out:json][timeout:35];(nwr["amenity"~"^(drinking_water|water_point|grave_yard|fuel)$"]${a};nwr["amenity"~"^(restaurant|fast_food|cafe|bar|shelter)$"]${r};nwr["man_made"="water_tap"]${a};nwr["amenity"="fountain"]["drinking_water"="yes"]${a};nwr["landuse"="cemetery"]${a};nwr["shop"~"^(convenience|supermarket|bakery|general)$"]${a};nwr["tourism"~"^(hotel|motel|guest_house|hostel|chalet|apartment|camp_site|alpine_hut|wilderness_hut)$"]${b};);out center tags;`;
}
/* 4.11 (Vianney : « qu'est-ce qu'il propose en alimentaire ou en hébergement ») : ce que le lieu déclare dans OpenStreetMap. Un mot inconnu n'est pas affiché. */
const CUISINES = { french: 'cuisine française', pizza: 'pizza', italian_pizza: 'pizza', kebab: 'kebab', burger: 'burgers', italian: 'italien', crepe: 'crêpes', pancake: 'crêpes', savory_pancakes: 'galettes', japanese: 'japonais', sushi: 'sushi', coffee_shop: 'café', sandwich: 'sandwichs', asian: 'asiatique', thai: 'thaï', chinese: 'chinois', vietnamese: 'vietnamien', korean: 'coréen', indian: 'indien', turkish: 'turc', regional: 'cuisine régionale', local: 'cuisine locale', breton: 'breton', tacos: 'tacos', french_tacos: 'tacos', mexican: 'mexicain', 'tex-mex': 'tex-mex', portuguese: 'portugais', spanish: 'espagnol', tapas: 'tapas', greek: 'grec', lebanese: 'libanais', moroccan: 'marocain', couscous: 'couscous', african: 'africain', caribbean: 'antillais', american: 'américain', mediterranean: 'méditerranéen', brasserie: 'brasserie', bistro: 'bistrot', chicken: 'poulet', seafood: 'fruits de mer', fish: 'poisson', steak_house: 'grillades', barbecue: 'grillades', grill: 'grillades', friture: 'fritures', fried_food: 'fritures', fries: 'frites', salad: 'salades', soup: 'soupes', pasta: 'pâtes', noodle: 'nouilles', poke: 'poké', hotdog: 'hot-dogs', bagel: 'bagels', breakfast: 'petit-déjeuner', brunch: 'brunch', tea: 'thé', juice: 'jus', bubble_tea: 'bubble tea', dessert: 'desserts', cake: 'gâteaux', ice_cream: 'glaces' };
function offreOsm(t, type) {
  const L = [], n = v => /^[1-9]\d*$/.test(v || '') ? +v : 0, pl = (x, m) => `${x} ${m}${x > 1 ? 's' : ''}`;
  if (type === 'dodo') {
    if (n(t.stars)) L.push(pl(n(t.stars), 'étoile')); if (n(t.rooms)) L.push(pl(n(t.rooms), 'chambre'));
    if (t.breakfast === 'yes') L.push('petit-déjeuner'); if (/^(yes|hot)$/.test(t.shower || '')) L.push('douche'); if (t.tents === 'yes') L.push('tentes acceptées'); if (t.tents === 'no') L.push('pas de tentes');
    if (t.reservation === 'required') L.push('réservation obligatoire'); if (t.reservation === 'members_only') L.push('réservé aux membres');
  }
  if (type !== 'eau' && type !== 'cim') (t.cuisine || '').split(/[;,]/).forEach(c => { c = c.trim().toLowerCase(); if (Object.hasOwn(CUISINES, c)) L.push(CUISINES[c]); });
  if (type === 'resto' && /^(yes|only)$/.test(t.takeaway || '')) L.push(t.takeaway === 'only' ? 'à emporter seulement' : 'à emporter');
  return [...new Set(L)].slice(0, 5).join(', ');
}
// Lieux d'une réponse, placés sur la ligne [lat, lon, km]. Si la route repasse au même endroit plus tard (aller-retour), le lieu compte aux deux passages.
function lireOsm(data, ligne) {
  const res = [];
  (data.elements || []).forEach(el => {
    const t = el.tags || {}, lat = el.lat ?? el.center?.lat, lon = el.lon ?? el.center?.lon; if (lat == null) return;
    const ty = OSM_TYPES.find(([, f]) => f(t)); if (!ty) return;
    const max = ty[0] === 'dodo' ? 2 : 1, passages = [];
    for (let i = 1; i < ligne.length; i++) {
      const A = ligne[i - 1], B = ligne[i], { d, f } = Moteur.distSegment({ lat, lon }, { lat: A[0], lon: A[1] }, { lat: B[0], lon: B[1] }); if (d > max) continue;
      const km = A[2] + f * (B[2] - A[2]), p = passages.at(-1);
      if (p && km - p.fin < 5) { p.fin = km; if (d < p.d) { p.d = d; p.km = km; } } else passages.push({ d, km, fin: km });
    }
    const oh = (t.opening_hours || '').trim(), dmin = Math.min(...passages.map(p => p.d));
    passages.filter(p => p.d < dmin + 0.3).forEach(p => res.push({ id: el.type[0] + el.id, lat: +lat.toFixed(6), lon: +lon.toFixed(6), km: Math.round(p.km * 10) / 10, type: ty[0], quoi: ty[2], nom: t.name || t.brand ? `${t.name || t.brand} (${ty[2].toLowerCase()})` : ty[2], oh, h24: oh === '24/7', ...(t.amenity === 'fuel' && /convenience|kiosk|yes|general|supermarket/.test(t.shop || '') ? { boutique: true } : {}), ok: ty[0] !== 'dodo' && ty[0] !== 'resto', ecart: Math.round(p.d * 100) / 100, tel: t.phone || t['contact:phone'] || '', web: t.website || t['contact:website'] || '', ...(offreOsm(t, ty[0]) ? { offre: offreOsm(t, ty[0]) } : {}), ...(t['website:menu'] ? { menu: t['website:menu'] } : {}) }));
  });
  return res;
}
// Dans un bourg, dix boulangeries ne changent rien : au plus 3 lieux de chaque sorte par km, d'abord ceux déjà choisis, puis ceux qui ont des horaires, puis les plus proches.
function trierOsm(L) {
  const vus = new Map(), n = {}, poids = o => (o.garde || o.ok !== (o.type !== 'dodo' && o.type !== 'resto') ? 10 : 0) + (o.oh ? 1 : 0) - (o.ecart || 0);
  return L.sort((a, b) => poids(b) - poids(a)).filter(o => {
    const p = vus.get(o.id) || []; if (p.some(k => Math.abs(k - o.km) < 5)) return false; vus.set(o.id, [...p, o.km]);
    const c = o.quoi + Math.floor(o.km); n[c] = (n[c] || 0) + 1; return n[c] <= 3;
  }).sort((a, b) => a.km - b.km);
}
const OSM_SERVEURS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'];
const attendre = ms => new Promise(ok => setTimeout(ok, ms));
// Une question à un serveur. Erreurs : « absent » (injoignable ou en panne), « occupe » (saturé, à redemander), « lourd » (trop long, à découper).
async function osmRequete(url, q) {
  const t0 = Date.now(), rate = genre => Object.assign(new Error('osm'), { genre });
  let r; try { r = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(45000) }); }
  catch (e) { throw rate(e.name === 'TimeoutError' ? 'lourd' : 'absent'); }
  if (!r.ok) throw rate(Date.now() - t0 > 15000 ? 'lourd' : 'occupe');
  let d; try { d = await r.json(); } catch (e) { throw rate(e.name === 'TimeoutError' ? 'lourd' : 'absent'); }
  if (/error|timed out/i.test(d.remark || '')) throw rate('lourd'); // réponse coupée en route
  return d;
}
// La vraie route si le fichier d'origine est encore là, sinon la trace allégée (un point par km)
async function ligneTrace(g) {
  try { const t = await IDB.get('gpx'); if (t) { const r = Moteur.lireGpx(t); if (Math.abs(r.totalKm - g.km) < 0.5) return r.ligne; } } catch (e) {}
  return g.pts.map(p => [p[0], p[1], p[2]]);
}
const unirZones = Z => Z.map(z => [...z]).sort((x, y) => x[0] - y[0]).reduce((L, z) => { const p = L.at(-1); if (p && z[0] <= p[1] + 0.5) p[1] = Math.max(p[1], z[1]); else L.push(z); return L; }, []);
let osmEnCours = null, osmMsg = '';
/* 3.98 : la trace est découpée en morceaux de 50 km. Chaque serveur en prend un à la fois ; un morceau raté repart dans la file,
   coupé en deux s'il est trop lourd. Chaque morceau reçu est gardé et utilisé tout de suite ; ceux qui manquent (osm.manque)
   sont redemandés par « Relancer », sans refaire le reste. Au bout de 6 minutes on s'arrête avec ce qu'on a. */
async function chercherOsm(pres) { // pres : km à chercher en premier
  const g = sortie.gpx; if (!g?.pts?.length || osmEnCours === g) return;
  osmEnCours = g; osmMsg = '';
  const ligne = await ligneTrace(g), fin = ligne.at(-1)[2], limite = Date.now() + 360e3, actif = () => sortie.gpx === g, file = [];
  const avant = sortie.osm;
  // une recherche d'avant la 4.8 s'arrêtait à 500 m de la route : on la refait en gardant les choix
  if (!avant?.manque?.length || avant.rayon !== 1) sortie.osm = { rayon: 1, date: today(), points: avant?.points || [], sans: avant?.sans, manque: [[0, fin]] };
  sortie.osm.manque.forEach(([a, b]) => { const n = Math.max(1, Math.ceil((b - a) / 50)); for (let i = 0; i < n; i++) file.push({ a: a + (b - a) * i / n, b: a + (b - a) * (i + 1) / n, essais: 0 }); });
  if (pres != null) file.sort((x, y) => Math.abs(x.a + x.b - 2 * pres) - Math.abs(y.a + y.b - 2 * pres));
  const enVol = new Set(), rates = []; let faits = 0, absents = 0;
  const etat = () => { const n = faits + file.length + enVol.size; osmMsg = `Recherche des lieux près de ta trace…${n > 1 ? ` ${faits} / ${n}` : ''}`; renderEtatOsm(); document.querySelectorAll('.rcherche').forEach(x => x.textContent = osmMsg); };
  const recu = (m, data) => {
    const pts = ligne.filter((p, i) => p[2] >= m.a && p[2] <= m.b || ligne[i + 1]?.[2] > m.a && p[2] < m.a || ligne[i - 1]?.[2] < m.b && p[2] > m.b);
    const O = sortie.osm, la = o => o.km >= m.a && o.km <= m.b, vieux = O.points.filter(la), neufs = lireOsm(data, pts);
    neufs.forEach(o => { const v = vieux.find(x => x.id === o.id && Math.abs(x.km - o.km) < 5); if (v) { o.ok = v.ok; if (v.garde) o.garde = true; } });
    // un lieu choisi avant et disparu de la carte reste dans le plan
    const choisis = vieux.filter(v => (v.garde || (v.ok && (v.type === 'resto' || v.type === 'dodo'))) && !neufs.some(o => o.id === v.id));
    O.points = trierOsm([...O.points.filter(o => !la(o)), ...choisis, ...neufs]);
    O.manque = unirZones([...file, ...enVol, ...rates].map(x => [x.a, x.b])); O.date = today();
  };
  etat(); calc(); // les alertes de Ravito montrent l'avancée
  await Promise.all(OSM_SERVEURS.map(async url => {
    let echecs = 0;
    while (actif() && Date.now() < limite) {
      const m = file.shift();
      if (!m) { if (!enVol.size) return; await attendre(500); continue; }
      enVol.add(m);
      try {
        const pts = ligne.filter((p, i) => p[2] >= m.a && p[2] <= m.b || ligne[i + 1]?.[2] > m.a && p[2] < m.a || ligne[i - 1]?.[2] < m.b && p[2] > m.b), d = await osmRequete(url, requeteOsm(pts));
        enVol.delete(m); if (!actif()) return;
        echecs = 0; faits++; recu(m, d); memoSortie(); etat(); majPlan();
      } catch (e) {
        enVol.delete(m); if (!e.genre) throw e;
        echecs++;
        if (e.genre === 'lourd') { m.essais++; if (m.b - m.a > 12) { const c = (m.a + m.b) / 2; file.push({ a: m.a, b: c, essais: 0 }, { a: c, b: m.b, essais: 0 }); } else if (m.essais > 3) rates.push(m); else file.push(m); }
        else file.unshift(m);
        if (e.genre === 'absent' && echecs > 1) { absents++; return; }
        if (echecs > 7) return;
        await attendre(1200 * echecs);
      }
    }
  }));
  if (osmEnCours === g) osmEnCours = null; if (!actif()) return;
  sortie.osm.manque = unirZones([...file, ...rates].map(x => [x.a, x.b])); osmMsg = '';
  if (sortie.osm.manque.length && !faits) osmMsg = navigator.onLine === false ? 'Pas de réseau : relance la recherche dès que tu en as.'
    : absents === OSM_SERVEURS.length && window.top !== window ? "L'aperçu n'a pas accès aux cartes. La recherche marche dans l'appli installée."
    : 'Les serveurs de cartes sont saturés. Réessaie dans quelques minutes.';
  memoSortie(); majPlan();
}
// État de la recherche, le même dans Ma sortie et dans Ravito
function renderEtatOsm() {
  const O = sortie.osm, M = O?.manque || [], cherche = osmEnCours && osmEnCours === sortie.gpx, tout = !O || (M.length && !O.points.length);
  const txt = !sortie.gpx?.pts ? '' : cherche ? osmMsg : osmMsg || (O && M.length && O.points.length ? `Carte incomplète : rien de connu ${M.map(([a, b]) => `du km ${fr(a, 0)} au km ${fr(b, 0)}`).join(', ')}.` : '');
  document.querySelectorAll('.osmetat').forEach(el => { el.textContent = txt; el.hidden = !txt; });
  document.querySelectorAll('.osmgo').forEach(b => { b.hidden = !sortie.gpx?.pts || cherche || (b.classList.contains('sirate') && O && !M.length); b.textContent = !O ? 'Proposer mes arrêts' : M.length ? (tout ? 'Relancer la recherche' : 'Chercher ce qui manque') : 'Actualiser les lieux'; });
}
// Après tout changement d'arrêt : temps, eau et nourriture sont recalculés partout
function majPlan() { calc(); memoCalc(); renderChecklist(); renderArrets(); }
/* 3.87 puis 3.98 : les lieux trouvés le long de la trace sont des propositions (ok). « garde » = choisi par la personne : il reste dans le plan
   quoi qu'il arrive. ok = false : retiré, plus jamais proposé. Restos et lieux où dormir : seulement si choisis (ok). */
const osmPt = o => ({ km: o.km, eau: o.type !== 'commerce' && o.type !== 'resto', nom: o.nom, h24: o.h24, oh: o.oh, cim: o.type === 'cim', resto: o.type === 'resto', cle: cleO(o) });
const osmFixes = () => (sortie.osm?.points || []).filter(o => o.type !== 'dodo' && o.ok && (o.garde || o.type === 'resto')).map(osmPt);
var candUtiles = [];
const osmRavitos = () => [...osmFixes(), ...candUtiles];
const enHiver = () => [10, 11, 0, 1, 2].includes(debutSortie().getMonth());
const lieuOsm = cle => (sortie.osm?.points || []).find(o => cleO(o) === cle);
const horloge = k => heureA(tempsA(k), chrono()?.total || 0);
const distTxt = e => e == null ? '' : e < 0.1 ? 'au bord de la route' : `à ${fr(Math.round(e * 20) * 50, 0)} m`;
/* 4.14 (Vianney : « on va pas dormir dès le kilomètre 0 », puis « dès la première nuit à partir de minuit ») : une proposition par nuit, 3 lieux, entre minuit et 5 h.
   Jamais avant 8 h de course (départ le soir) ni quand l'arrivée est à moins de 3 h. */
const DODO_MIN_H = 8, NB_LIEUX = 3;
function couchers() {
  const c = chrono(), R = [], d0 = debutSortie(); if (!c) return R;
  for (let j = 1; ; j++) {
    const minuit = (new Date(d0.getFullYear(), d0.getMonth(), d0.getDate() + j) - d0) / 3600e3, de = Math.max(minuit, DODO_MIN_H); if (de > c.total - 3) return R;
    if (de <= minuit + 4 && !siestesPlacees().some(z => z.h > minuit - 3 && z.h < minuit + 6)) R.push({ cible: de, de, a: Math.max(minuit + 5, de + 2), veille: minuit - 12 });
  }
}
function ligneDodo(o) {
  return `<div class="dodo"><span><b>km ${fr(o.km, 0)}</b> · ${esc(o.nom)}<br><small>${horloge(o.km)} · ${distTxt(o.ecart)}<br>${infosLieu(o).join('<br>')}</small></span><button type="button" class="ghost small" data-dormir="${esc(cleO(o))}">Dormir ici</button></div>`;
}
const choixDodo = () => { const h = +S().profil?.dodoH || 3; return `<div class="dodoh"><span class="lbl">Je dors</span><div class="segc">${[[0.5, '30 min'], [1.5, '1 h 30'], [3, '3 h'], [6, '6 h']].map(([v, t]) => `<button type="button" data-dodoh="${v}" aria-pressed="${h === v}">${t}</button>`).join('')}</div></div>`; };
// Où dormir : les 3 lieux les plus proches de l'heure visée, puis les autres
function dodosNuit(n) {
  const L = (sortie.osm?.points || []).filter(o => o.type === 'dodo' && !o.ok).map(o => ({ o, t: tempsA(o.km) })).filter(x => x.t >= n.de && x.t <= n.a), pris = [];
  // des genres différents : trois abris au même endroit ne sont pas un choix
  const note = x => Math.abs(x.t - n.cible) + 0.3 * (x.o.ecart || 0) + 1.5 * pris.filter(y => y.quoi === x.o.quoi).length;
  while (pris.length < NB_LIEUX && L.length) { L.sort((x, y) => note(x) - note(y)); pris.push(L.shift().o); }
  const tri = X => X.sort((x, y) => x.km - y.km);
  return { choix: tri(pris), autres: tri(L.map(x => x.o)) };
}
/* 4.14 (Vianney : « 3 lieux différents toutes les 3 heures de course ») : à 3 h, 6 h, 9 h… de course, 3 lieux au plus, ouverts au passage (ou horaires inconnus en journée).
   On préfère : près de l'heure visée, sans détour, ouvert à coup sûr, un resto plutôt qu'un bar ou un magasin, des genres différents.
   Rien d'ouvert (la nuit) : le dernier lieu avant et le premier après. Un repas déjà choisi à cette heure-là : plus de proposition. */
const REPAS_H = 3;
function repasRoute() {
  const c = chrono(), P = sortie.osm?.points; if (!c || !P?.length) return [];
  const plan = new Set(dernierCalc?.pr?.stops.map(x => x.cle)), choisis = P.filter(o => o.ok && (o.type === 'resto' || (o.type === 'commerce' && o.garde))).map(o => tempsA(o.km));
  const L = P.filter(o => (o.type === 'resto' ? !o.ok : o.type === 'commerce' && o.ok && !o.garde && !douteux(o) && !plan.has(cleO(o)))).map(o => { const t = tempsA(o.km); return { o, t, v: ouvertPassage(o, t) }; }).filter(x => x.v !== false && x.t >= REPAS_H / 2);
  const R = [], genre = o => o.type === 'commerce' ? o.quoi : o.offre || o.quoi, propre = o => o.nom.replace(/ \([^)]*\)$/, '');
  for (let T = REPAS_H; T < c.total - 1; T += REPAS_H) {
    if (choisis.some(t => Math.abs(t - T) <= REPAS_H / 2)) continue;
    const pris = [], reste = L.filter(x => x.t > T - REPAS_H / 2 && x.t <= T + REPAS_H / 2), note = x => Math.abs(x.t - T) + (x.o.ecart || 0) + (x.v === null ? 0.5 : 0) + (x.o.type === 'commerce' ? 1 : 0) + (x.o.quoi === 'Café' && (!x.o.offre || /^(café|thé|bubble tea|jus|glaces)?(, )?(à emporter)?$/.test(x.o.offre)) ? 0.7 : 0) + (pris.some(y => genre(y.o) === genre(x.o)) ? 0.7 : 0) + (pris.some(y => propre(y.o) === propre(x.o)) ? 5 : 0);
    while (pris.length < NB_LIEUX && reste.length) { reste.sort((x, y) => note(x) - note(y)); pris.push(reste.shift()); }
    if (pris.length) R.push({ de: T, a: T, lieux: pris.map(x => x.o).sort((x, y) => x.km - y.km) });
    else if (R.at(-1)?.vide && R.at(-1).a === T - REPAS_H) R.at(-1).a = T;
    else R.push({ de: T, a: T, vide: true, lieux: [] });
  }
  const vus = new Set(R.flatMap(r => r.lieux.map(cleO)));
  R.forEach(r => { if (!r.vide) return;
    const avant = L.filter(x => x.t <= r.de - REPAS_H / 2).sort((x, y) => y.t - x.t)[0], apres = L.filter(x => x.t > r.a + REPAS_H / 2).sort((x, y) => x.t - y.t)[0];
    r.avant = avant?.o; r.apres = apres?.o; r.lieux = [r.avant, r.apres].filter(o => o && !vus.has(cleO(o))); r.lieux.forEach(o => vus.add(cleO(o))); });
  return R;
}
function renderOsm() {
  const g = sortie.gpx, box = $('osmbox'); renderEtatOsm();
  box.hidden = !g; $('gpxcarte').hidden = !!g; if (!g) return;
  const P = sortie.osm?.points;
  $('osmtitre').textContent = `Trace ${g.nom} · ${fr(g.km, 0)} km${g.dplus ? ` · ${fr(g.dplus, 0)} m D+` : ' · sans altitude'}`;
  $('osmlien').hidden = !P?.length;
  const R = repasRoute(), vus = new Set(R.flatMap(r => r.lieux.map(cleO))), A = (P || []).filter(o => o.type === 'resto' && !o.ok && !vus.has(cleO(o)) && tempsA(o.km) >= REPAS_H / 2), tot = chrono()?.total || 0;
  $('osmresto').innerHTML = R.map(r => `<h4>${r.vide ? `${r.a > r.de ? `De ${heureA(r.de - REPAS_H / 2, tot)} à ${heureA(Math.min(tot, r.a + REPAS_H / 2), tot)}` : `Vers ${heureA(r.de, tot)}`} : rien d'ouvert connu` : `Vers ${heureA(r.de, tot)}, km ${fr(chrono().kA(r.de), 0)}`}</h4>` +
    (r.vide ? `<p class="hint">${[r.avant ? `Dernier ouvert avant : km ${fr(r.avant.km, 0)}.` : '', r.apres ? `Premier après : km ${fr(r.apres.km, 0)}.` : ''].filter(Boolean).join(' ')}</p>` : '') + r.lieux.map(o => ligneLieu(o, 'data-choisir')).join('')).join('') + autresLieux(A, 'data-choisir');
}
const autresLieux = (L, attr) => L.length ? `<details class="autres"><summary>${L.length > 1 ? `Les ${L.length} autres lieux` : 'Un autre lieu'}</summary>${L.map(o => attr === 'data-dormir' ? ligneDodo(o) : ligneLieu(o, attr)).join('')}</details>` : '';
const etatLieu = o => { if (o.type === 'cim' || o.type === 'eau') { const t = tempsA(o.km); return [eauFermee(o, t) ? 'fermé à ton passage' : '', o.type === 'cim' ? 'eau probable' : '', enHiver() ? 'souvent coupée en hiver' : '', o.type === 'cim' && !o.oh && nuitA(t) ? 'portail peut-être fermé la nuit' : ''].filter(Boolean).join(', '); } if (douteux(o)) return 'boutique à vérifier'; const v = ouvertPassage(o, tempsA(o.km)); return v === true ? 'ouvert' : v === false ? (o.oh ? 'fermé à ton passage' : 'sans doute fermé (nuit)') : 'horaires à vérifier'; };
document.addEventListener('click', e => { const b = e.target.closest?.('.osmgo, [data-cherche]'); if (b) chercherOsm(b.dataset.cherche ? +b.dataset.cherche : null); });
$('osmresto').addEventListener('click', e => { const c = e.target.dataset?.choisir; if (c) choisirLieu(c); });
document.addEventListener('click', e => { const v = e.target.dataset?.dodoh; if (v == null) return; Store.set('profil', { ...S().profil, dodoH: +v }); renderArrets(); calc(); });

/* ---------- 3.98 : choisir ses arrêts dans Ravito. Garder, changer (un lieu voisin) ou retirer ; ajout à la main en secours. ---------- */
let chgCle = null, ajout = null; // carte dont la liste « Changer » est ouverte ; formulaire d'ajout ouvert (man = arrêt saisi en cours de modification)
const photoArrets = () => { const a = [JSON.stringify(sortie.osm || null), $('rav').value, $('cafsieste').value], n = { ...noms }; return () => { sortie.osm = JSON.parse(a[0]); $('rav').value = a[1]; $('cafsieste').value = a[2]; noms = n; majArrets(); }; };
function majArrets() {
  memoSortie(); majPlan();
  if (sortie.valide) enregistrerSortie(); // la sortie validée garde la bonne heure d'arrivée
}
const manquesPlan = () => (dernierCalc?.pr?.stops || []).flatMap(s => (s.manque || []).map(m => ({ ...m, de: s.km })));
function retirerArret(s) {
  const undo = photoArrets(), avant = manquesPlan().length, St = dernierCalc.pr.stops.filter(x => !x.cand || x.remplir || x.manger?.n > 0), i = St.findIndex(x => x.cle ? x.cle === s.cle : x.man != null && x.man === s.man);
  if (s.man != null) { const L = lireRavitos(); delete noms[Math.round(s.km)]; ecrireRavitos(L.filter(r => r.man !== s.man)); }
  else { const o = lieuOsm(s.cle); if (!o) return; o.ok = false; delete o.garde; }
  // rien d'autre n'est proposé à la place entre l'arrêt d'avant et celui d'après : retirer veut dire « je ne m'arrête pas là »
  if (sortie.osm && i > 0) sortie.osm.sans = unirZones([...(sortie.osm.sans || []), [St[i - 1].km, St[i + 1]?.km ?? St.at(-1).km]]);
  chgCle = null; majArrets();
  toast(manquesPlan().length > avant ? 'Arrêt retiré, mais il te manquera de quoi tenir : regarde en rouge.' : 'Arrêt retiré.', undo);
}
// Une ligne de lieu à choisir : km, nom, heure de passage, état, distance à la trace, lien vers la carte
const lienCarte = (o, mot = 'carte') => `<button type="button" class="lien" data-voir="${esc(cleO(o))}">${esc(mot)}</button>`;
/* Horaires OpenStreetMap écrits en français : « Mo-Sa 08:00-19:30; Su off » → « lun–sam 8 h–19 h 30 · dim fermé ». Un mot inconnu reste tel quel. */
const HOR_MOTS = { Mo: 'lun', Tu: 'mar', We: 'mer', Th: 'jeu', Fr: 'ven', Sa: 'sam', Su: 'dim', PH: 'jours fériés', SH: 'vacances scolaires', off: 'fermé', closed: 'fermé', open: 'ouvert', Jan: 'janv.', Feb: 'févr.', Mar: 'mars', Apr: 'avr.', May: 'mai', Jun: 'juin', Jul: 'juil.', Aug: 'août', Sep: 'sept.', Oct: 'oct.', Nov: 'nov.', Dec: 'déc.', sunrise: 'lever du soleil', sunset: 'coucher du soleil', week: 'semaine' };
const horairesFr = oh => !oh ? '' : oh.trim() === '24/7' ? '24 h/24, 7 j/7' : oh.replace(/(\d\d?):(\d\d)/g, (_, h, m) => `${+h} h${m === '00' ? '' : ' ' + m}`).replace(/[A-Za-z]+/g, (w, i, t) => w === 'h' ? w : HOR_MOTS[w] ?? w).replace(/\s*-\s*/g, '–').replace(/\s*(;|\|\|)\s*/g, ' · ').replace(/,\s*/g, ', ').replace(/ · $/, '');
// Téléphones à toucher pour appeler (plusieurs numéros possibles), et site
const liensTel = o => (o.tel || '').split(/[;,\/]/).map(t => t.trim()).filter(t => t.replace(/\D/g, '').length >= 4).map(t => `<a class="tel" href="tel:${t.replace(/\(0\)/g, '').replace(/[^+\d]/g, '')}">${esc(t)}</a>`);
const lienWeb = (u, mot) => u ? `<a href="${esc(/^https?:/i.test(u) ? u : 'https://' + u)}" target="_blank" rel="noopener">${mot}</a>` : '', lienSite = o => [lienWeb(o.menu, 'menu'), lienWeb(o.web, 'site')].filter(Boolean).join(' · ');
// Horaires, puis téléphone, site et carte ; rien quand la carte ne le dit pas
/* 4.10 (Vianney : horaires et téléphone de Google) : Google interdit de garder ses infos dans l'appli, on ouvre donc sa fiche.
   Recherche du nom autour du lieu exact ; sans nom, de la sorte de lieu. Eau et cimetières : simple point. */
const parPoint = o => /^(eau|cim)$/.test(o.type) || o.nom === 'Abri';
const adresseGoogle = o => parPoint(o) ? `https://www.google.com/maps/search/?api=1&query=${o.lat},${o.lon}`
  : `https://www.google.com/maps/search/${encodeURIComponent((o.nom.endsWith(` (${o.quoi.toLowerCase()})`) ? o.nom.slice(0, -o.quoi.length - 3) + (o.quoi === 'Station-service' ? ' station-service' : '') : o.quoi).replace(/[/]/g, ' '))}/@${o.lat},${o.lon},17z`;
const lienGoogle = o => `<a href="${esc(adresseGoogle(o))}" target="_blank" rel="noopener">${parPoint(o) ? 'Google Maps' : 'Voir sur Google'}</a>`;
const infosLieu = o => [esc(o.offre || ''), o.oh ? esc(horairesFr(o.oh)) : '', [...liensTel(o), lienSite(o), /^(eau|cim)$/.test(o.type) ? '' : lienGoogle(o), lienCarte(o)].filter(Boolean).join(' · ')].filter(Boolean);
const ligneLieu = (o, attr, plus) => `<div class="dodo"><span><b>km ${fr(o.km, 0)}</b> · ${esc(o.nom)}<br><small>${[horloge(o.km), etatLieu(o), distTxt(o.ecart)].filter(Boolean).join(' · ')}${plus ? `<br>${plus}` : ''}<br>${infosLieu(o).join('<br>')}</small></span><button type="button" class="ghost small" ${attr}="${esc(cleO(o))}">Choisir</button></div>`;
/* 4.8 (Vianney) : quand on est à sec, les vrais lieux de la route, dans les 10 km avant et après. Ceux d'avant d'abord ;
   rien dans les 10 km avant : on remonte jusqu'à l'arrêt précédent. Fermés au passage et pompes automatiques écartés. Au plus 2 par tranche de 3 km. */
function lieuxManque(s, m) {
  const pris = new Set(dernierCalc?.pr?.stops.map(x => x.cle)), n = {}, bon = o => (m.eau ? ['eau', 'cim', 'commerce', 'resto'] : ['commerce', 'resto']).includes(o.type) && !pris.has(cleO(o)) && !douteux(o) && (o.ecart ?? 0) <= 1 && o.km > s.km + 1 && o.km < m.a - 0.5 && (o.type === 'eau' || o.type === 'cim' ? !eauFermee(o, tempsA(o.km)) : ouvertPassage(o, tempsA(o.km)) !== false);
  const L = (sortie.osm?.points || []).filter(bon), rang = o => Math.abs(o.km - m.sec) + 5 * (o.ecart || 0) + (m.eau ? { eau: 0, cim: 1.5, commerce: 12, resto: 15 }[o.type] : o.type === 'resto' ? 3 : 0);
  const garder = (X, max) => X.sort((a, b) => rang(a) - rang(b)).filter(o => { const c = Math.floor(o.km / 3); n[c] = (n[c] || 0) + 1; return n[c] <= 2; }).slice(0, max).sort((a, b) => a.km - b.km);
  const tot = L.filter(o => o.km <= m.sec), pres = tot.filter(o => o.km >= m.sec - 10);
  return { avant: garder(pres.length ? pres : tot, 5), loin: !pres.length && tot.length > 0, apres: garder(L.filter(o => o.km > m.sec && o.km <= m.sec + 10), 3) };
}
/* 4.9 (Vianney) : la carte de Ravito, repliée par défaut. La trace, les arrêts du plan, les lieux à choisir près d'un point à sec et où dormir.
   Leaflet est chargé à la première ouverture ; sans réseau, le fond manque mais la trace et les lieux restent. */
let carte = null, carteLigne = null, carteVue = null; // carteVue : ce qu'il faut cadrer (lieu, points) à la prochaine mise à jour
const chargerLeaflet = () => chargerLeaflet.p ||= new Promise((ok, ko) => { const c = document.createElement('link'); c.rel = 'stylesheet'; c.href = 'leaflet/leaflet.css'; document.head.append(c); const j = document.createElement('script'); j.src = 'leaflet/leaflet.js'; j.onload = ok; j.onerror = () => { chargerLeaflet.p = null; ko(); }; document.head.append(j); });
function pointsCarte() {
  const P = new Map(), St = dernierCalc?.pr?.stops || [], mettre = (o, genre) => { if (o && o.lat != null && !P.has(cleO(o))) P.set(cleO(o), { o, genre }); };
  St.forEach(s => { if (s.cle && !(s.cand && !s.remplir && !(s.manger?.n > 0))) mettre(lieuOsm(s.cle), 'arret'); });
  (sortie.osm?.points || []).filter(o => o.type === 'dodo' && o.ok).forEach(o => mettre(o, 'arret'));
  St.forEach(s => (s.manque || []).forEach(m => { const { avant, apres } = lieuxManque(s, m); [...avant, ...apres].forEach(o => mettre(o, 'choix')); }));
  const c = St.find(s => s.cle && s.cle === chgCle); if (c) voisins(c).forEach(o => mettre(o, 'change'));
  if (sortie.osm?.points?.length) { couchers().forEach(n => dodosNuit(n).choix.forEach(o => mettre(o, 'dodo'))); repasRoute().forEach(r => r.lieux.forEach(o => mettre(o, 'repas'))); }
  if (carteVue?.cle) mettre(lieuOsm(carteVue.cle), lieuOsm(carteVue.cle)?.type === 'dodo' ? 'dodo' : 'autre');
  return [...P.values()];
}
const bulle = ({ o, genre }) => `<b>km ${fr(o.km, 0)}</b> · ${esc(o.nom)}<br>${[horloge(o.km), etatLieu(o), distTxt(o.ecart)].filter(Boolean).join(' · ')}<br>${[esc(o.offre || ''), o.oh ? esc(horairesFr(o.oh)) : '', [...liensTel(o), lienSite(o), lienGoogle(o)].filter(Boolean).join(' · ')].filter(Boolean).join('<br>')}${genre === 'arret' ? '' : `<br><button type="button" class="small" ${genre === 'dodo' ? 'data-dormir' : genre === 'change' ? 'data-prendre' : 'data-choisir'}="${esc(cleO(o))}">${genre === 'dodo' ? 'Dormir ici' : 'Choisir'}</button>`}`;
/* 4.11 (Vianney) : le sens du parcours. Une flèche tous les 90 pixels de trace, donc autant à tous les zooms, recalculées après chaque déplacement.
   Sur un aller-retour, chaque sens a ses flèches à droite de la trace, comme on roule. */
function majFleches() {
  if (!carte?.fleches || !carteLigne) return;
  const PAS = 90, z = carte.getZoom(), l = carteLigne.l, vue = carte.getPixelBounds(), F = [], marge = 20; carte.fleches.clearLayers();
  if (carteLigne.z !== z) { let c = 0, a = null; carteLigne.z = z; carteLigne.px = l.map(p => { const q = carte.project(p, z); if (a) c += Math.hypot(q.x - a.x, q.y - a.y); a = q; return { x: q.x, y: q.y, c }; }); }
  const P = carteLigne.px, fin = P.at(-1).c; let i = 1;
  const en = (c, k) => { while (k < P.length - 1 && P[k].c < c) k++; while (k > 1 && P[k - 1].c > c) k--; const A = P[k - 1], B = P[k], f = B.c > A.c ? Math.min(1, Math.max(0, (c - A.c) / (B.c - A.c))) : 0; return { x: A.x + f * (B.x - A.x), y: A.y + f * (B.y - A.y), k }; };
  for (let c = Math.min(PAS / 2, fin / 2); c < fin; c += PAS) {
    const p = en(c, i); i = p.k; if (p.x < vue.min.x - marge || p.x > vue.max.x + marge || p.y < vue.min.y - marge || p.y > vue.max.y + marge) continue;
    const a = en(c - 8, i), b = en(c + 8, i), n = Math.hypot(b.x - a.x, b.y - a.y); if (n < 4) continue; // demi-tour ou lacets serrés : pas de sens lisible
    F.push({ x: p.x, y: p.y, c, u: (b.x - a.x) / n, v: (b.y - a.y) / n });
  }
  F.forEach(f => {
    // l'autre sens passe-t-il au même endroit ?
    const retour = F.some(g => { const dx = g.x - f.x, dy = g.y - f.y; return Math.abs(g.c - f.c) > PAS / 2 && f.u * g.u + f.v * g.v < -0.7 && Math.abs(dx * f.v - dy * f.u) < 14 && Math.abs(dx * f.u + dy * f.v) <= PAS; }), k = retour ? 13 : 0;
    L.marker(carte.unproject([f.x - f.v * k, f.y + f.u * k], z), { pane: 'fleches', interactive: false, keyboard: false, icon: L.divIcon({ className: 'cfleche', iconSize: [22, 22], html: `<svg viewBox="-9 -9 18 18" style="transform:rotate(${Math.round(Math.atan2(f.v, f.u) * 180 / Math.PI)}deg)"><path d="M-5-6 7 0-5 6-2 0z"/></svg>` }) }).addTo(carte.fleches);
  });
}
async function majCarte() {
  const d = $('cartebox'), g = sortie.gpx; d.hidden = !g?.pts;
  if (d.hidden || !d.open) return;
  try { await chargerLeaflet(); } catch (e) { $('carte').textContent = 'Carte indisponible sans réseau.'; return; }
  if (carteLigne?.g !== g) { const l = await ligneTrace(g); if (sortie.gpx !== g) return; carteLigne = { g, l: l.map(p => [p[0], p[1]]) }; carteVue ||= { tout: true }; }
  if (!d.open || $('v-calcul').hidden) return;
  if (!carte) {
    $('carte').textContent = ''; carte = L.map('carte', { zoomControl: false }); carte.attributionControl.setPrefix(false); L.control.zoom({ position: 'bottomleft', zoomInTitle: 'Zoomer', zoomOutTitle: 'Dézoomer' }).addTo(carte);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>' }).addTo(carte);
    carte.fitBounds(carteLigne.l); carte.createPane('trace').style.zIndex = 380; carte.createPane('fleches').style.zIndex = 390; carte.couche = L.layerGroup().addTo(carte); carte.fleches = L.layerGroup().addTo(carte); carte.on('moveend', majFleches);
  }
  carte.invalidateSize(); const ouverte = carte.ouverte; carte.couche.clearLayers();
  L.polyline(carteLigne.l, { className: 'ctrace', pane: 'trace', interactive: false }).addTo(carte.couche);
  (dernierCalc?.pr?.stops || []).flatMap(s => s.manque || []).forEach(m => { const p = posA(g, m.sec); L.marker([p.lat, p.lon], { icon: L.divIcon({ className: 'csec', html: m.eau ? 'à sec' : 'à court', iconSize: null }), interactive: false }).addTo(carte.couche); });
  const M = new Map(); pointsCarte().forEach(x => { const k = cleO(x.o), c = L.circleMarker([x.o.lat, x.o.lon], { radius: 10, className: 'cpt c-' + x.genre }).bindPopup(() => bulle(x), { maxWidth: 260 }).addTo(carte.couche); c.on('popupopen', () => carte.ouverte = k); c.on('popupclose', () => { if (carte.ouverte === k) carte.ouverte = null; }); M.set(k, c); });
  const v = carteVue; carteVue = null;
  if (v?.tout) carte.fitBounds(carteLigne.l, { animate: false });
  else if (v?.pts?.length) carte.fitBounds(v.pts, { padding: [40, 40], maxZoom: 14, animate: false });
  else if (v?.cle && M.has(v.cle)) { const c = M.get(v.cle); carte.setView(c.getLatLng(), 14, { animate: false }); c.openPopup(); }
  else if (ouverte && M.has(ouverte)) M.get(ouverte).openPopup();
  majFleches();
}
function voirCarte(v) { carteVue = v; const d = $('cartebox'); if (d.open) majCarte(); else d.open = true; d.scrollIntoView({ block: 'start' }); }
$('cartebox').addEventListener('toggle', () => majCarte());
document.addEventListener('click', e => {
  const b = e.target.closest?.('[data-voir], [data-voirsec]'); if (!b) return; e.preventDefault();
  if (b.dataset.voir) return voirCarte({ cle: b.dataset.voir });
  const [km, eau] = b.dataset.voirsec.split('|'), St = dernierCalc?.pr?.stops || [], s = St.find(x => (x.manque || []).some(m => Math.abs(m.sec - km) < 0.1 && !!m.eau === !!+eau)), m = s?.manque.find(m => Math.abs(m.sec - km) < 0.1 && !!m.eau === !!+eau); if (!m) return;
  const { avant, apres } = lieuxManque(s, m), p = posA(sortie.gpx, m.sec); voirCarte({ pts: [[p.lat, p.lon], ...[...avant, ...apres].map(o => [o.lat, o.lon])] });
});
$('cartebox').addEventListener('click', e => {
  const d = e.target.closest?.('button')?.dataset; if (!d) return;
  if (d.choisir) choisirLieu(d.choisir); else if (d.dormir) dormirIci(d.dormir); else if (d.prendre) prendreLieu(d.prendre, chgCle);
});
function choisirLieu(cle) { const o = lieuOsm(cle), undo = photoArrets(); if (!o) return; o.ok = true; o.garde = true; majArrets(); toast(`Arrêt ajouté au km ${fr(o.km, 0)}.`, undo); }
function prendreLieu(cle, pour) { const o = lieuOsm(cle), v = lieuOsm(pour), undo = photoArrets(); if (!o) return; if (v) { v.ok = false; delete v.garde; } o.ok = true; o.garde = true; chgCle = null; majArrets(); toast(`Arrêt déplacé au km ${fr(o.km, 0)}.`, undo); }
function choixManque(s, m) {
  const O = sortie.osm, km = `<button type="button" class="ghost small" data-ajkm="${m.ici}" data-ajty="${m.eau ? 'e' : 'c'}">Saisir un km</button>`;
  if (!sortie.gpx?.pts) return `<p>Importe ta trace GPX : l'appli te listera les lieux sur ta route.</p><div class="ract"><button type="button" class="small" data-trace>Importer ma trace</button>${km}</div>`;
  const { avant, loin, apres } = lieuxManque(s, m), cherche = osmEnCours && osmEnCours === sortie.gpx;
  const trou = !O || O.rayon !== 1 || (O.manque || []).some(([a, b]) => a < m.sec + 10 && b > Math.max(s.km, m.sec - 10)), mot = m.eau ? 'à sec' : 'à court';
  const bouton = cherche ? `<p class="rcherche">${esc(osmMsg)}</p>` : trou ? `${osmMsg ? `<p>${esc(osmMsg)}</p>` : ''}<div class="ract"><button type="button" class="small" data-cherche="${Math.round(m.sec)}">${avant.length || apres.length ? 'Chercher plus de lieux' : 'Chercher les lieux sur ma route'}</button>${avant.length || apres.length ? '' : km}</div>` : '';
  if (!avant.length && !apres.length) return bouton || `<p>Aucun lieu ouvert connu à moins de 1 km de ta trace entre le km ${fr(s.km, 0)} et le km ${fr(Math.min(m.a, m.sec + 10), 0)}. Pars avec plus ${m.eau ? "d'eau" : 'à manger'}, ou :</p><div class="ract">${km}</div>`;
  return `<button type="button" class="ghost small vcarte" data-voirsec="${m.sec}|${m.eau ? 1 : 0}">Voir sur la carte</button>` + (loin ? '<p>Rien dans les 10 km avant. Plus tôt sur ta route :</p>' : '') + avant.map(o => ligneLieu(o, 'data-choisir')).join('') +
    (apres.length ? `${avant.length ? '' : `<p>Aucun lieu connu avant d'être ${mot}.</p>`}<p class="tard">Trop tard, sauf à ${m.eau ? "économiser l'eau" : 'te rationner'} :</p>` + apres.map(o => ligneLieu(o, 'data-choisir', `${fr(Math.max(1, o.km - m.sec), 0)} km après être ${mot}`)).join('') : '') + bouton;
}
// Lieux voisins pour « Changer » : les plus proches, au plus 2 par tranche de 3 km ; seulement des commerces si on doit y acheter à manger
function voisins(s) {
  const St = dernierCalc.pr.stops, pris = new Set(St.map(x => x.cle)), n = {}, avant = St.filter(x => x.km < s.km && x.secKm).at(-1);
  const max = avant && avant.secKm > s.km ? avant.secKm : Infinity, ecart = o => Math.abs(o.km - s.km) + (!(s.manger?.n > 0) && o.type === 'commerce' ? 10 : 0); // pas plus loin que l'eau de l'arrêt précédent
  return (sortie.osm?.points || []).filter(o => ['eau', 'cim', 'commerce'].includes(o.type) && !pris.has(cleO(o)) && Math.abs(o.km - s.km) <= 25 && o.km <= max && (!(s.manger?.n > 0) || o.type === 'commerce'))
    .sort((a, b) => ecart(a) - ecart(b)).filter(o => { const c = Math.floor(o.km / 3); n[c] = (n[c] || 0) + 1; return n[c] <= 2; }).slice(0, 8).sort((a, b) => a.km - b.km);
}
$('rplan').addEventListener('toggle', e => { const n = e.target.dataset?.n; if (n && e.target.isConnected) nuitOuverte = e.target.open ? n : nuitOuverte === n ? null : nuitOuverte; }, true);
$('rplan').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return; const d = b.dataset, carte = b.closest('[data-cle], [data-man]');
  const s = carte && dernierCalc?.pr?.stops.find(x => carte.dataset.cle ? x.cle === carte.dataset.cle : x.man === +carte.dataset.man);
  if (d.act === 'garder' && s) { const o = lieuOsm(s.cle); if (o) { o.garde = true; majArrets(); } }
  else if (d.act === 'changer' && s) { chgCle = chgCle === s.cle ? null : s.cle; calc(); }
  else if (d.act === 'retirer' && s) retirerArret(s);
  else if (d.act === 'modifier' && s) { ouvrirAjout({ man: s.man, km: s.km, t: s.type === 'eau' ? 'e' : 'c', min: lireRavitos().find(r => r.man === s.man)?.min }); }
  else if (d.prendre && s) prendreLieu(d.prendre, s.cle);
  else if (d.ajkm) ouvrirAjout({ km: +d.ajkm, t: d.ajty });
  else if (d.pasten) { const avant = contenants(), x = avant.find(c => c.id === d.pasten); majCt(l => { const c = l.find(c => c.id === d.pasten); if (c) { c.contenu = 'elec'; c.sel = true; delete c.pp; } }); toast(`${x?.nom || 'Contenant'} : pastilles ajoutées.`, () => majCt(l => l.splice(0, l.length, ...avant))); }
  else if (d.dormir) dormirIci(d.dormir);
  else if (d.trace != null) $('gpx').click();
  else if (d.choisir) choisirLieu(d.choisir);
  else if (d.sommeil != null) { const undo = photoArrets(), L = lireSiestes(), x = siestesPlacees().find(z => z.i === +d.sommeil); ecrireSiestes(L.filter((_, i) => i !== +d.sommeil)); if (x) (sortie.osm?.points || []).forEach(o => { if (o.type === 'dodo' && o.ok && Math.abs(o.km - x.km) < 3) o.ok = false; }); majArrets(); toast('Sommeil retiré.', undo); }
});
function dormirIci(cle) {
  const o = lieuOsm(cle); if (!o) return; const undo = photoArrets(), h = +S().profil?.dodoH || 3;
  o.ok = true; ecrireSiestes([...lireSiestes(), { km: o.km, min: h * 60 }]); majArrets(); toast(`${hm(h)} de sommeil au km ${fr(o.km, 0)}.`, undo);
}

const AJ_T = [['c', 'Magasin'], ['e', "Point d'eau"], ['s', 'Sieste']];
function ouvrirAjout(x) {
  ajout = { t: 'c', ...x }; $('ajform').hidden = false; $('ajout').hidden = true; $('ajkm').value = x?.km ?? ''; $('ajmin').value = x?.min ?? ''; $('ajok').textContent = x?.man != null ? 'Enregistrer' : 'Ajouter'; majAjout();
  $('ajform').scrollIntoView({ block: 'center' }); $('ajkm').focus();
}
function majAjout() { const p = { ...PROFIL_DEFAUT, ...S().profil }; $('ajmin').placeholder = ajout.t === 's' ? +p.sieste || 20 : ajout.t === 'e' ? +p.arre || 5 : +p.arrc || 15; $('ajtype').innerHTML = AJ_T.map(([k, n]) => `<button type="button" data-ajt="${k}" aria-pressed="${k === ajout.t}">${n}</button>`).join(''); }
function fermerAjout() { ajout = null; $('ajform').hidden = true; $('ajout').hidden = false; }
$('ajout').addEventListener('click', () => ouvrirAjout());
$('ajtype').addEventListener('click', e => { const t = e.target.dataset?.ajt; if (t) { ajout.t = t; majAjout(); } });
$('ajnon').addEventListener('click', fermerAjout);
$('ajform').addEventListener('submit', e => {
  e.preventDefault(); const km = +$('ajkm').value, tot = +$('km').value || 0, min = $('ajmin').value === '' ? null : Math.max(0, Math.round(+$('ajmin').value));
  if (!(km > 0) || km >= tot) { toast(`Indique un km entre 1 et ${fr(tot - 1, 0)}.`); return; }
  const undo = photoArrets(), { t, man } = ajout;
  let L = lireRavitos(); if (man != null) { const v = L.find(r => r.man === man); if (v && v.km !== km) delete noms[Math.round(v.km)]; L = L.filter(r => r.man !== man); }
  if (t === 's') ecrireSiestes([...lireSiestes(), { km, min }]); else L.push({ km, eau: t === 'e', min });
  ecrireRavitos(L.sort((a, b) => a.km - b.km)); fermerAjout(); majArrets(); toast(man != null ? 'Arrêt modifié.' : 'Arrêt ajouté.', undo);
});
$('osmoubli').addEventListener('click', () => { const undo = photoSortie(); sortie.gpx = null; sortie.osm = null; memoSortie(); osmMsg = ''; majPlan(); toast('Trace retirée.', undo); });
renderOsm();
/* Ma sortie : ouverte tant qu'elle est vide, repliée en une ligne une fois remplie */
if (!sortieOnglet()) ouvrirBloc(sortie.remplie ? null : 'sortie');
$('svalide').addEventListener('click', () => { if (sortie.valide) return; sortie.remplie = true; sortie.valide = true; memoSortie(); majValide(); if (sortieOnglet()) { location.hash = '#checklist'; return; } ouvrirBloc(null); $('sortie').scrollIntoView({ behavior: 'smooth', block: 'start' }); });

/* ---------- 4.16 (Vianney) : la fiche de route, une ou plusieurs images à garder dans ses photos pour ne pas ouvrir l'appli en roulant.
   Les arrêts du plan en plein ; en pointillé, ce qu'on peut trouver en plus : un lieu pour manger par créneau de 3 h, deux pour dormir par nuit. ---------- */
var fiche = { urls: [], blobs: [], n: 0 };
const nomCourt = o => o.nom.replace(/ \([^)]*\)$/, '');
// Horaires du jour de passage seulement (« 7 h–13 h, 15 h–19 h 30 ») ; '' si inconnus ou illisibles
function plagesJour(oh, d) {
  const R = []; let de = null;
  for (let m = 0; m <= 1440; m += 5) {
    const v = m < 1440 ? ouvertA(oh, new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, m)) : false; if (v === null) return '';
    if (v && de === null) de = m; else if (!v && de !== null) { R.push([de, m]); de = null; }
  }
  const h = m => `${Math.floor(m / 60)} h${m % 60 ? ' ' + String(m % 60).padStart(2, '0') : ''}`;
  return R.map(([a, b]) => `${h(a)}–${h(b)}`).join(', ');
}
function ouvertureFiche(o, t) {
  if (o.h24) return 'Ouvert 24 h/24';
  const v = ouvertPassage(o, t), p = o.oh ? plagesJour(o.oh, new Date(debutSortie().getTime() + t * 3600e3)) : '';
  if (v === false) return `${o.oh ? 'Fermé' : 'Sans doute fermé'} à ton passage${p ? ` (${p})` : ''}`;
  return p ? `Ouvert ${p}` : 'Horaires à vérifier';
}
function lignesFiche() {
  const c = chrono(), pr = dernierCalc?.pr; if (!c || !pr) return [];
  const L = [], tel = o => (o.tel || '').split(/[;,\/]/)[0].trim(), P = sortie.osm?.points || [];
  pr.stops.forEach(s => {
    (s.manque || []).forEach(m => L.push({ km: m.sec, t: c.tA(m.sec), alerte: true, nom: m.eau ? "À sec d'eau" : 'Plus rien à manger', faire: s.manque && m.a >= c.km - 0.5 ? "Rien de prévu avant l'arrivée" : `Prochain arrêt prévu : km ${fr(m.a, 0)}` }));
    if (s.type === 'depart' || s.type === 'arrivee') return;
    const achat = s.manger?.n || 0, o = s.cle ? lieuOsm(s.cle) : null; if (s.cand && !s.remplir && !achat) return;
    const past = (s.fill || []).reduce((t, { x, v }) => t + (typeCt(x) === 'elec' ? ppPlein(x, v) : 0), 0);
    const faire = [s.remplir ? `Remplir ${fr(s.litres)} L${past ? ` + ${nbPast(past)} pastille${past > 1 ? 's' : ''}` : ''}` : '', achat ? `Acheter ${achat} portion${achat > 1 ? 's' : ''}` : ''].filter(Boolean).join('\n');
    let info = '';
    if (o && (o.type === 'eau' || o.type === 'cim')) { const x = eauPeuSure(o) && secoursEau(o); info = [etatLieu(o), x ? `sinon km ${fr(x.km, 0)}` : ''].filter(Boolean).join(', '); info = info && info[0].toUpperCase() + info.slice(1); }
    else if (o) info = douteux(o) ? 'Boutique à vérifier' : ouvertureFiche(o, s.t);
    else if (s.ferme) info = 'Sans doute fermé à ton passage';
    L.push({ km: s.km, t: s.t, types: [s.eauDispo && !s.resto ? 'boire' : '', s.type === 'commerce' && !s.ferme ? 'manger' : ''].filter(Boolean), nom: o ? nomCourt(o) : noms[Math.round(s.km)] || (s.type === 'eau' ? "Point d'eau" : 'Magasin'), faire, info });
  });
  siestesPlacees().forEach(s => { const m = s.min ?? (+{ ...PROFIL_DEFAUT, ...S().profil }.sieste || 0), o = P.find(x => x.type === 'dodo' && x.ok && Math.abs(x.km - s.km) < 3);
    L.push({ km: s.km, t: s.h + 0.01, types: ['dormir'], nom: o ? nomCourt(o) : m >= 60 ? 'Dormir' : 'Sieste', faire: m >= 60 ? hm(m / 60) + ' de sommeil' : `${fr(m, 0)} min`, info: o ? tel(o) : '' }); });
  if (P.length) {
    const repas = L.filter(x => x.types?.includes('manger')).map(x => x.t), vus = new Set();
    const plus = (o, type) => { const t = tempsA(o.km); if (vus.has(cleO(o))) return; vus.add(cleO(o)); L.push({ km: o.km, t, option: true, types: [type], nom: nomCourt(o), info: type === 'dormir' ? tel(o) : ouvertureFiche(o, t) }); };
    repasRoute().forEach(r => {
      if (r.vide) return r.lieux.forEach(o => { if (!repas.some(t => Math.abs(t - tempsA(o.km)) < 1)) plus(o, 'manger'); }); // la nuit : dernier ouvert avant, premier après
      if (repas.some(t => Math.abs(t - r.de) <= REPAS_H / 2)) return;
      plus([...r.lieux].sort((a, b) => (ouvertPassage(b, tempsA(b.km)) === true) - (ouvertPassage(a, tempsA(a.km)) === true) || Math.abs(tempsA(a.km) - r.de) - Math.abs(tempsA(b.km) - r.de))[0], 'manger');
    });
    couchers().forEach(n => dodosNuit(n).choix.sort((a, b) => !!b.tel - !!a.tel || Math.abs(tempsA(a.km) - n.cible) - Math.abs(tempsA(b.km) - n.cible)).slice(0, 2).forEach(o => plus(o, 'dormir')));
  }
  return L.sort((a, b) => a.km - b.km || a.t - b.t);
}
// Noir sur blanc : ce qui se lit le mieux en plein soleil, et s'imprime. 1080 px de large = un écran de téléphone ; 2 160 px de haut au plus.
const COUL_FICHE = { boire: ['BOIRE', '#1257c4'], manger: ['MANGER', '#b23c00'], dormir: ['DORMIR', '#6338b8'] };
function dessinerFiche() {
  const W = 1080, HMAX = 2160, TETE = 170, PIED = 84, X = 270, D = W - 40, L = lignesFiche(), c = chrono(), police = (g, t) => `${g} ${t}px system-ui,-apple-system,"Segoe UI",Roboto,sans-serif`;
  if (!L.length) return [];
  const m = document.createElement('canvas').getContext('2d');
  const couper = (x, txt, f, large, max) => { // au plus « max » lignes, puis « … »
    x.font = f; const R = ['']; for (const w of txt.split(' ')) { const e = R.at(-1) ? R.at(-1) + ' ' + w : w; if (x.measureText(e).width <= large || !R.at(-1)) R[R.length - 1] = e; else R.push(w); }
    if (R.length > max) R.splice(max - 1, Infinity, R.slice(max - 1).join(' '));
    return R.map(r => { if (x.measureText(r).width <= large) return r; while (r && x.measureText(r + '…').width > large) r = r.slice(0, -1); return r.trimEnd() + '…'; }); };
  L.forEach(l => {
    l.txt = [...couper(m, l.nom, police(700, 46), D - X, l.option ? 1 : 2).map(t => [t, police(700, 46), l.alerte ? '#b3200c' : '#000', 54]),
      ...(l.faire ? l.faire.split('\n').flatMap(f => couper(m, f, police(600, 42), D - X, 2)).map(t => [t, police(600, 42), '#000', 52]) : []),
      ...(l.info ? couper(m, l.info, police(500, 38), D - X, 2).map(t => [t, police(500, 38), /fermé/i.test(l.info) ? '#b3200c' : '#333', 48]) : [])];
    l.h = 22 + (l.alerte ? 0 : 62) + l.txt.reduce((t, x) => t + x[3], 0) + 22;
  });
  const couperPages = lim => { const R = [[]]; let h = 0; L.forEach(l => { if (h + l.h > lim && R.at(-1).length) { R.push([]); h = 0; } R.at(-1).push(l); h += l.h; }); return R; };
  const lim = HMAX - TETE - PIED; let pages = couperPages(lim); // autant de pages, mais remplies pareil : pas de dernière page avec une seule ligne
  for (let x = lim - 40; x > 400; x -= 40) { const p = couperPages(x); if (p.length > pages.length) break; pages = p; }
  const HT = Math.max(...pages.map(p => p.reduce((t, l) => t + l.h, 0)));
  return pages.map((p, i) => {
    const cv = document.createElement('canvas'); cv.width = W; cv.height = TETE + HT + PIED; const x = cv.getContext('2d');
    x.fillStyle = '#fff'; x.fillRect(0, 0, W, cv.height); x.fillStyle = '#0E1A1F'; x.fillRect(0, 0, W, TETE); x.textBaseline = 'alphabetic';
    x.fillStyle = '#C8F169'; x.font = police(800, 58); x.fillText(pages.length > 1 ? `Km ${i ? fr(p[0].km, 0) : 0} à ${fr(i < pages.length - 1 ? pages[i + 1][0].km : c.km, 0)}` : `${fr(c.km, 0)} km`, 40, 76);
    if (pages.length > 1) { x.textAlign = 'right'; x.fillText(`${i + 1}/${pages.length}`, D, 76); x.textAlign = 'left'; }
    x.fillStyle = '#fff'; x.font = police(500, 38); x.fillText(couper(x, `Départ ${heureA(0)}, arrivée ${heureA(c.total)}${pages.length > 1 ? `, ${fr(c.km, 0)} km` : ''}`, police(500, 38), D - 40, 1)[0], 40, 134);
    let y = TETE;
    p.forEach((l, j) => {
      if (l.alerte) { x.fillStyle = '#ffe6e0'; x.fillRect(0, y, W, l.h); }
      if (j) { x.fillStyle = '#9aa5a2'; x.fillRect(0, y - 1, W, 3); }
      x.fillStyle = l.alerte ? '#b3200c' : l.option ? '#444' : '#000'; x.font = police(l.option ? 600 : 800, 80); const k = fr(l.km, 0); x.fillText(k, 40, y + 92, X - 60);
      x.font = police(500, 34); x.fillText('km', 42, y + 134);
      let yy = y + 22;
      const heure = () => { x.textAlign = 'right'; x.fillStyle = '#333'; x.font = police(600, 38); x.fillText(heureA(l.t), D, y + 62); x.textAlign = 'left'; };
      if (!l.alerte) {
        let px = X; (l.types || []).forEach(t => { const [mot, coul] = COUL_FICHE[t]; x.font = police(800, 32); const w = x.measureText(mot).width + 36; x.beginPath(); x.roundRect(px + 2, yy + 2, w, 46, 12);
          if (l.option) { x.strokeStyle = coul; x.lineWidth = 4; x.setLineDash([10, 7]); x.stroke(); x.setLineDash([]); x.fillStyle = coul; } else { x.fillStyle = coul; x.fill(); x.fillStyle = '#fff'; }
          x.fillText(mot, px + 20, yy + 37); px += w + 14; }); heure(); yy += 62;
      }
      l.txt.forEach(([t, f, coul, h]) => { x.font = f; x.fillStyle = coul; x.fillText(t, X, yy + h * 0.78); yy += h; });
      y += l.h;
    });
    x.fillStyle = '#9aa5a2'; x.fillRect(0, cv.height - PIED, W, 3); x.fillStyle = '#444'; x.font = police(500, 28);
    x.fillText(`${L.some(l => l.option) ? 'Pointillé : lieu possible, hors plan. ' : ''}Fiche du ${jourFr(today()).replace(/\.$/, '')}. Lieux © OpenStreetMap.`, 40, cv.height - 30, W - 80);
    return cv;
  });
}
// Ce qui rend une fiche déjà enregistrée périmée : un arrêt, une quantité ou une heure de passage (à la demi-heure) qui change
const signeFiche = () => { const pr = dernierCalc?.pr; return pr ? JSON.stringify([debutSortie().getTime(), ...pr.stops.filter(s => !s.cand || s.remplir || s.manger?.n > 0).map(s => [Math.round(s.km), Math.round(s.t * 2), Math.round((s.remplir ? s.litres : 0) * 2), s.manger?.n || 0]), $('cafsieste').value]) : ''; };
function renderFiche() {
  const d = $('fichebox'), signe = signeFiche(), vieille = !!sortie.fiche && sortie.fiche !== signe; d.hidden = !lignesFiche().length;
  d.classList.toggle('vide', vieille); d.querySelector('summary span').textContent = vieille ? 'À réenregistrer' : sortie.fiche ? 'Enregistrée' : 'Km, boire, manger, dormir';
  if (d.hidden || !d.open) return;
  const n = ++fiche.n, C = dessinerFiche();
  Promise.all(C.map(cv => new Promise(ok => cv.toBlob(ok, 'image/png')))).then(B => {
    if (n !== fiche.n) return; // le plan a encore changé entre-temps
    fiche.urls.forEach(u => URL.revokeObjectURL(u)); fiche.blobs = B; fiche.urls = B.map(b => URL.createObjectURL(b)); fiche.signe = signe;
    $('ficheimgs').innerHTML = fiche.urls.map((u, i) => `<img src="${u}" width="${C[i].width}" height="${C[i].height}" alt="Fiche de route, image ${i + 1} sur ${B.length}">`).join('');
    $('fichego').textContent = B.length > 1 ? `Enregistrer les ${B.length} images` : "Enregistrer l'image"; $('fichego').disabled = false;
  });
}
$('fichebox').addEventListener('toggle', renderFiche);
$('fichego').addEventListener('click', async () => {
  const F = fiche.blobs.map((b, i) => new File([b], `vialtra-fiche-${$('sdate').value || today()}${fiche.blobs.length > 1 ? `-${i + 1}` : ''}.png`, { type: 'image/png' })); if (!F.length) return;
  // iPhone : seul le partage propose « Enregistrer l'image ». Android : un téléchargement apparaît tout seul dans la galerie.
  if (/iPhone|iPad|iPod/.test(navigator.userAgent) && navigator.canShare?.({ files: F })) { try { await navigator.share({ files: F }); } catch (e) { return; } }
  else for (const f of F) { const a = document.createElement('a'), u = URL.createObjectURL(f); a.href = u; a.download = f.name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 60000); await new Promise(ok => setTimeout(ok, 400)); }
  sortie.fiche = fiche.signe; memoSortie(); renderFiche(); toast(F.length > 1 ? `${F.length} images enregistrées.` : 'Image enregistrée.');
});

/* ---------- Notes ---------- */
let noteEdit = null;
$('ndate').value = today();
function renderNotes() {
  const q = $('nq').value.trim().toLowerCase(), t = $('nfilt').value;
  const ns = Object.values(S().notes).filter(n => (!t || n.tag === t) && (!q || n.texte.toLowerCase().includes(q)))
    .sort((a, b) => (b.date + b.cree).localeCompare(a.date + a.cree));
  $('nlist').innerHTML = ns.map(n => `<article class="card"><header><span>${esc(dfr(n.date))}<em class="tag">${esc(n.tag)}</em></span><span class="row"><button type="button" class="ghost small" data-nedit="${esc(n.id)}">Modifier</button><button type="button" class="danger small" data-ndel="${esc(n.id)}">Supprimer</button></span></header><p>${esc(n.texte)}</p></article>`).join('')
    || `<p class="empty">${Object.keys(S().notes).length ? 'Aucune note ne correspond.' : 'Pas encore de note. Après ta prochaine sortie, écris ce qui a marché et ce qui a coincé.'}</p>`;
  { const n = Object.keys(S().notes).length; $('ncount').textContent = n ? `${n} note${n > 1 ? 's' : ''}` : 'Aucune'; }
}
function finNote() { noteEdit = null; $('ntxt').value = ''; $('ndate').value = today(); $('nsave').textContent = 'Enregistrer'; $('ncancel').hidden = true; }
$('nf').addEventListener('submit', () => {
  const texte = $('ntxt').value.trim(); if (!texte) return $('ntxt').focus();
  const modif = !!noteEdit, base = modif ? S().notes[noteEdit] : { id: uid(), cree: new Date().toISOString() };
  Store.put('notes', { ...base, texte, tag: $('ntag').value, date: $('ndate').value || today() });
  finNote(); toast(modif ? 'Note modifiée.' : 'Note enregistrée.');
});
$('ncancel').addEventListener('click', finNote);
$('nlist').addEventListener('click', e => {
  const { nedit, ndel } = e.target.dataset;
  if (nedit) { const n = S().notes[nedit]; noteEdit = nedit; document.querySelector('#v-notes details[data-nsec="new"]').open = true; $('ntxt').value = n.texte; $('ntag').value = n.tag; $('ndate').value = n.date; $('nsave').textContent = 'Enregistrer la modification'; $('ncancel').hidden = false; $('ntxt').focus(); scrollTo(0, 0); }
  if (ndel) { const n = S().notes[ndel]; Store.del('notes', ndel); toast('Note supprimée.', () => Store.put('notes', n)); }
});
$('nq').addEventListener('input', renderNotes); $('nfilt').addEventListener('change', renderNotes);

// Dictée du navigateur (Chrome Android) ; sinon le micro du clavier fait l'affaire
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let reco = null, base = '';
if (SR) {
  $('nmic').hidden = false;
  $('nmic').addEventListener('click', () => {
    if (reco) { reco.stop(); return; }
    reco = new SR(); reco.lang = 'fr-FR'; reco.interimResults = true; reco.continuous = true;
    base = $('ntxt').value.trim();
    reco.onresult = ev => {
      let fin = '', tmp = '';
      for (let i = ev.resultIndex; i < ev.results.length; i++) (ev.results[i].isFinal ? (fin += ev.results[i][0].transcript) : (tmp += ev.results[i][0].transcript));
      if (fin) base = (base + ' ' + fin.trim()).trim();
      $('ntxt').value = (base + ' ' + tmp).trim();
    };
    reco.onend = () => { reco = null; $('nmic').setAttribute('aria-pressed', 'false'); $('nmic').textContent = 'Dicter'; };
    reco.onerror = ev => { if (ev.error === 'not-allowed') toast('Micro refusé : utilise la dictée du clavier.'); };
    try { reco.start(); $('nmic').setAttribute('aria-pressed', 'true'); $('nmic').textContent = 'Arrêter la dictée'; } catch (e) { reco = null; }
  });
}

/* ---------- Vélo ---------- */
let entEdit = null;
$('edate').value = today();
/* ---------- Garage : plusieurs vélos ----------
   Le vélo choisi (veloActif) est recopié dans profil (type, pneus, poids, jante…), velo (nom, km) et pressions :
   tout le reste de l'appli lit ces champs sans changement. garderVelo() range cette copie dans velos[] avant
   de changer de vélo ou d'exporter. Les entretiens portent l'id de leur vélo. */
const CHAMPS_VELO = ['typev', 'pneu', 'pvel', 'jint', 'diam', 'jante', 'carc'];
function garderVelo(st = S()) {
  if (!Array.isArray(st.velos)) return;
  const i = st.velos.findIndex(v => v.id === st.veloActif); if (i < 0) return;
  const p = st.profil || {};
  st.velos[i] = { ...st.velos[i], ...Object.fromEntries(CHAMPS_VELO.map(k => [k, p[k] ?? PROFIL_DEFAUT[k]])), nom: st.velo?.nom || '', km: +st.velo?.km || 0, pressions: st.pressions || [] };
}
function migrerGarage() {
  const st = S(); if (!st.init || (Array.isArray(st.velos) && st.velos.length)) return false;
  const id = 'v' + uid(); st.velos = [{ id }]; st.veloActif = id; garderVelo(st);
  Object.values(st.entretien || {}).forEach(e => { if (!e.velo) e.velo = id; });
  Store.set('velos', st.velos); return true; // la sauvegarde relance l'affichage
}
const entretiensVelo = () => Object.values(S().entretien || {}).filter(e => !e.velo || e.velo === S().veloActif);
const nomVelo = v => v.nom || ({ route: 'Vélo de route', gravel: 'Gravel', vtt: 'VTT' }[v.typev] || 'Vélo');
function choisirVelo(id, depuisSortie) {
  const st = S(); if (id === st.veloActif || !st.velos?.some(v => v.id === id)) return;
  garderVelo(st);
  const v = st.velos.find(x => x.id === id);
  st.profil = { ...st.profil, ...Object.fromEntries(CHAMPS_VELO.map(k => [k, v[k] ?? PROFIL_DEFAUT[k]])) };
  st.velo = { nom: v.nom || '', km: +v.km || 0 }; st.pressions = v.pressions || []; st.veloActif = id;
  if (enVelo()) { // à pied, choisir un vélo ne change pas l'activité de la sortie
    const ty = v.typev || 'gravel', cur = sortie.terrain;
    const t = ty === 'route' ? 'route' : cur === 'route' ? ty : cur; // un vélo tout-chemin garde gravel cassant, VTT ou bikepacking
    sortie.terrain = t; $('s_terrain').value = t; sortie.vman = false; $('v').value = VIT_TERRAIN[t]; memoSortie(); majActivite();
  }
  Store.set('veloActif', id); toast(`Vélo : ${nomVelo(v)}.`);
}
function renderGarage() {
  const st = S(); garderVelo(st); const vs = st.velos || [];
  const opts = vs.map(v => `<option value="${v.id}"${v.id === st.veloActif ? ' selected' : ''}>${esc(nomVelo(v))}</option>`).join('');
  document.querySelectorAll('.choixvelo').forEach(s => { if (document.activeElement !== s) s.innerHTML = opts; });
  $('vchoixbox').hidden = vs.length < 2; $('svelobox').hidden = vs.length < 2 || !enVelo();
  if ($('garage').contains(document.activeElement)) return;
  $('garage').innerHTML = vs.map(v => `<div class="garage${v.id === st.veloActif ? ' actif' : ''}"><button type="button" class="ghost" data-gsel="${v.id}" aria-pressed="${v.id === st.veloActif}">${v.id === st.veloActif ? '● ' : '○ '}${esc(nomVelo(v))}<small>${esc({ route: 'Route', gravel: 'Gravel', vtt: 'VTT' }[v.typev] || '')}${+v.pneu ? ` · ${v.pneu} mm` : ''}${+v.km ? ` · ${fr(+v.km, 0)} km` : ''}${+v.vcal ? ` · ${fr(+v.vcal)} km/h calibrés` : ''}</small></button>${vs.length > 1 ? `<button type="button" class="ghost" data-gdel="${v.id}" aria-label="Retirer ${esc(nomVelo(v))}">✕</button>` : ''}</div>`).join('');
  $('gtitre').textContent = `Vélo choisi : ${nomVelo(vs.find(v => v.id === st.veloActif) || {})}`;
}
document.addEventListener('change', e => { if (e.target.classList.contains('choixvelo')) choisirVelo(e.target.value, e.target.id === 'svelo'); });
$('garage').addEventListener('click', e => {
  const s = e.target.closest('[data-gsel]'), d = e.target.closest('[data-gdel]');
  if (s) choisirVelo(s.dataset.gsel);
  if (d) {
    const st = S(); garderVelo(st); const avant = JSON.parse(JSON.stringify({ velos: st.velos, veloActif: st.veloActif }));
    const v = st.velos.find(x => x.id === d.dataset.gdel);
    if (d.dataset.gdel === st.veloActif) choisirVelo(st.velos.find(x => x.id !== d.dataset.gdel).id);
    Store.set('velos', S().velos.filter(x => x.id !== d.dataset.gdel));
    toast(`${nomVelo(v)} retiré du garage.`, () => { Store.get().velos = avant.velos; Store.set('veloActif', S().veloActif); });
  }
});
$('gadd').addEventListener('click', () => {
  const st = S(), id = 'v' + uid(), typev = st.profil?.typev === 'route' ? 'gravel' : 'route';
  garderVelo(st);
  st.velos = [...st.velos, { id, nom: '', km: 0, typev, pressions: [], ...Object.fromEntries(['pneu', 'pvel', 'jint', 'diam', 'jante', 'carc'].map(k => [k, PROFIL_DEFAUT[k]])) }];
  st.veloActif = null; // pour que choisirVelo charge le nouveau sans écraser l'ancien
  const anc = st.velos.at(-2).id; st.veloActif = anc; choisirVelo(id);
  toast('Vélo ajouté : règle son type et ses pneus ci-dessous, son nom dans la page Vélo.');
});
/* ---------- Chaussures : nom, km, seuil d'usure ---------- */
function renderShoes() {
  if ($('shoes').contains(document.activeElement)) return;
  const L = S().chaussures || [];
  $('shoes').innerHTML = L.length ? L.map(c => `<div class="form shoe" data-sh="${c.id}"><label>Nom<input data-k="nom" type="text" value="${esc(c.nom)}" placeholder="ex. Trail 2026"></label><label>Km faits<input data-k="km" type="number" inputmode="numeric" min="0" value="${c.km || ''}"></label><label>À changer vers (km)<input data-k="max" type="number" inputmode="numeric" min="100" value="${c.max || 800}"></label><div class="row" style="align-items:end"><button type="button" class="ghost" data-shdel="${c.id}">Retirer</button></div>${+c.km >= (+c.max || 800) ? '<p class="hint" style="grid-column:1/-1;color:var(--warn,#ff6f59)">Usure atteinte : pense à les remplacer.</p>' : ''}</div>`).join('') : '<p class="empty">Aucune paire notée.</p>';
}
$('shoes').addEventListener('change', e => {
  const b = e.target.closest('[data-sh]'), k = e.target.dataset.k; if (!b || !k) return;
  Store.set('chaussures', (S().chaussures || []).map(c => c.id === b.dataset.sh ? { ...c, [k]: k === 'nom' ? e.target.value.trim() : Math.max(0, +e.target.value || 0) } : c));
});
$('shoes').addEventListener('click', e => { const d = e.target.dataset.shdel; if (!d) return; const avant = S().chaussures; Store.set('chaussures', avant.filter(c => c.id !== d)); toast('Chaussures retirées.', () => Store.set('chaussures', avant)); });
$('shadd').addEventListener('click', () => Store.set('chaussures', [...(S().chaussures || []), { id: 'c' + uid(), nom: '', km: 0, max: 800 }]));
const SUIVIS = ['Nettoyage', 'Lubrification chaîne', 'Préventif tubeless', 'Révision'];
// 3.59 : seuils simples pour dire quand refaire (km depuis le dernier, ou jours)
const SEUILS = { 'Nettoyage': { km: 500, a: 'Nettoyage à faire' }, 'Lubrification chaîne': { km: 400, a: 'Chaîne à graisser' }, 'Préventif tubeless': { j: 90, a: 'Préventif tubeless à refaire' }, 'Révision': { km: 5000, j: 365, a: 'Révision à faire' } };
function resteEnt(t, e, kmAct) { // { alerte, txt }
  const s = SEUILS[t]; if (!s || !e) return { alerte: false, txt: '' };
  const dk = kmAct && e.km !== '' && e.km != null ? kmAct - e.km : null, j = jours(e.date), r = [];
  if (s.km && dk != null) r.push(s.km - dk); const rj = s.j ? s.j - j : null;
  const alerte = r.some(x => x <= 0) || (rj != null && rj <= 0);
  const txt = alerte ? 'à refaire maintenant' : [r.length ? `dans ${fr(r[0], 0)} km` : '', rj != null ? `dans ${rj} j` : ''].filter(Boolean).join(' ou ');
  return { alerte, txt: txt && !alerte ? 'à refaire ' + txt : txt };
}
var vOuvert = null;
document.addEventListener('toggle', e => { const d = e.target; if (!d.classList?.contains('vvig')) return; if (d.open) { vOuvert = d.dataset.vsec; document.querySelectorAll('#v-velo details.vvig').forEach(x => { if (x !== d) x.open = false; }); } else if (vOuvert === d.dataset.vsec) vOuvert = null; }, true);
document.addEventListener('click', e => {
  const t = e.target.closest('[data-fait]')?.dataset.fait; if (!t) return;
  const km = +S().velo?.km || '', x = { id: uid(), cree: new Date().toISOString(), velo: S().veloActif, type: t, piece: '', date: today(), km, note: '', cout: '' };
  Store.put('entretien', x); toast(`${t} noté aujourd'hui.`, () => Store.del('entretien', x.id));
});
function renderVelo() {
  const st = S(), v = st.velo || {}, kmAct = +v.km || 0;
  if (document.activeElement !== $('vnom')) $('vnom').value = v.nom || '';
  if (document.activeElement !== $('vkm')) $('vkm').value = v.km || '';
  $('vtitle').textContent = v.nom || 'Mon vélo';
  $('ekm').placeholder = kmAct ? String(kmAct) : 'ex. 5400';
  const ents = entretiensVelo().sort((a, b) => b.date.localeCompare(a.date) || (+b.km || 0) - (+a.km || 0));
  $('vfigs').innerHTML = SUIVIS.map(t => {
    const e = ents.find(x => x.type === t);
    if (!e) return `<div class="fig"><b>—</b><span>${t} : jamais noté</span></div>`;
    const j = jours(e.date), dk = kmAct && e.km !== '' && e.km != null ? kmAct - e.km : null;
    const { alerte, txt } = resteEnt(t, e, kmAct);
    return `<div class="fig ${alerte ? 'alert' : 'key'}"><b>${j <= 0 ? "Aujourd'hui" : `il y a ${j} j`}</b><span>${t}${dk != null ? ` · ${fr(dk, 0)} km depuis` : ''}${txt ? ` · ${txt}` : ''}</span></div>`;
  }).join('');
  const parPiece = {};
  ents.filter(e => e.type === 'Pièce changée' && e.piece).forEach(e => { const k = e.piece.trim().toLowerCase(); if (!parPiece[k]) parPiece[k] = e; });
  const pcs = Object.values(parPiece).map(e => ({ e, dk: kmAct && e.km !== '' && e.km != null ? kmAct - e.km : null })).sort((a, b) => (b.dk ?? -1) - (a.dk ?? -1));
  const max = Math.max(1, ...pcs.map(p => p.dk || 0));
  $('wear').innerHTML = pcs.map(({ e, dk }) => `<div><b>${esc(e.piece)}</b><span>${dk != null ? fr(dk, 0) + ' km' : '—'} · changée le ${esc(dfr(e.date))}</span><span class="track"><i style="width:${dk != null ? dk / max * 100 : 0}%"></i></span></div>`).join('')
    || `<p class="empty">Note un « Pièce changée » avec son kilométrage pour suivre l'usure.${kmAct ? '' : ' Renseigne aussi le compteur actuel en haut.'}</p>`;
  $('elist').innerHTML = ents.length ? `<div class="scroll"><table class="stack"><thead><tr><th>Date</th><th>Intervention</th><th>Km</th><th>Détail</th><th></th></tr></thead><tbody>${ents.map(e =>
    `<tr><td>${esc(dfr(e.date))}</td><td>${esc(e.type)}${e.piece ? ' : ' + esc(e.piece) : ''}</td><td>${e.km !== '' && e.km != null ? fr(e.km, 0) : ''}</td><td>${esc(e.note || '')}${e.cout ? ` (${fr(e.cout, 2)} €)` : ''}</td><td><span class="row"><button type="button" class="ghost small" data-eedit="${esc(e.id)}">Modifier</button><button type="button" class="danger small" data-edel="${esc(e.id)}">Supprimer</button></span></td></tr>`).join('')}</tbody></table></div>`
    : '<p class="empty">Aucune intervention notée.</p>';
  const pc = pressionConseillee({ ...PROFIL_DEFAUT, ...st.profil });
  const jl = { crochet: 'tubeless, jante à crochets', hookless: 'tubeless, jante sans crochets (hookless)', chambre: 'avec chambre à air' }[st.profil?.jante] || 'tubeless, jante à crochets';
  $('pconseil').innerHTML = pc
    ? `<p style="margin:0 0 6px">Point de départ pour ${fr(pc.total, 0)} kg en tout, pneus de ${fr(pc.pneu, 0)} mm, ${esc(jl)}${pc.defauts.length ? ` (valeurs par défaut : ${pc.defauts.join(', ')} ; à préciser dans Profil)` : ''} :</p><div class="grid"><div class="fig key"><b>${fr(pc.sec_av, 2)} / ${fr(pc.sec_ar, 2)}</b><span>bar avant / arrière, sec</span></div><div class="fig"><b>${fr(pc.mouille_av, 2)} / ${fr(pc.mouille_ar, 2)}</b><span>bar avant / arrière, mouillé</span></div></div><p class="hint" style="margin:8px 0 0">Source : formule du calculateur SRAM AXS (axs.sram.com), reconstituée à partir de son code par un développeur indépendant (github.com/StefanOOEDevBot/mcp-tirepressure). Ce n'est pas un outil officiel de SRAM. Comparée en décembre 2026 au calculateur SRAM sur 4 cas (gravel sec, mouillé, hookless, route) : mêmes valeurs à 0,01 bar près. Elle tient compte du poids, de la largeur du pneu et de la jante, du type de jante, de la carcasse et du terrain, mais pas des sacoches : avec beaucoup de poids à l'arrière, monte un peu l'arrière. Vérifie toujours la pression maximale indiquée sur ton pneu et ta jante.</p><div class="row" style="margin-top:8px"><button type="button" class="ghost small" id="padopt">Ajouter à mon tableau</button></div>`
    : `<p style="margin:0">Indique ton poids dans <a href="#reglages">Profil</a> pour obtenir une pression conseillée.</p>`;
  renderPress();
  // 3.75 : Vélo comme Profil et Ravito, vignettes repliables, une ouverte, résumé à droite, rouge si à refaire
  $('vsuivis').innerHTML = SUIVIS.map(t => { // 3.88 : une ligne par entretien, rouge si à refaire
    const e = ents.find(x => x.type === t), { alerte, txt } = resteEnt(t, e, kmAct);
    return `<div class="entl${alerte ? ' alerte' : ''}"><span><b>${esc(t)}</b><small>${e ? (alerte ? 'À refaire' : esc(txt.replace(/^à refaire /, ''))) : 'Jamais noté'}</small></span><button type="button" class="ghost small" data-fait="${esc(t)}">Fait</button></div>`;
  }).join('');
  const sum = (k, txt, vide) => { const d = document.querySelector(`#v-velo details[data-vsec="${k}"]`); if (!d) return; d.querySelector('summary span').textContent = txt; d.classList.toggle('vide', !!vide); };
  sum('velo', [v.nom, kmAct ? fr(kmAct, 0) + ' km' : 'compteur à remplir'].filter(Boolean).join(' · '), !kmAct);
  sum('pieces', pcs.length ? `${pcs.length} pièce${pcs.length > 1 ? 's' : ''} suivie${pcs.length > 1 ? 's' : ''}` : 'Aucune');
  sum('histo', ents.length ? `${ents.length} intervention${ents.length > 1 ? 's' : ''}` : 'Vide');
  sum('noter', entEdit ? 'Modification en cours' : '');
  sum('press', pc ? `${fr(pc.moy_av, 2)} / ${fr(pc.moy_ar, 2)} bar` : 'Poids à remplir', !pc);
}
function renderPress() {
  if ($('press').contains(document.activeElement)) return;
  const pr = S().pressions || [];
  $('press').innerHTML = (pr.length ? `<div class="scroll"><table class="press"><thead><tr><th>Conditions</th><th>Avant (bar)</th><th>Arrière (bar)</th><th></th></tr></thead><tbody>${pr.map((r, i) =>
    `<tr><td><input type="text" data-p="${i}" data-k="cond" value="${esc(r.cond)}" aria-label="Conditions"></td><td><input type="text" inputmode="decimal" data-p="${i}" data-k="av" value="${esc(r.av)}" aria-label="Avant"></td><td><input type="text" inputmode="decimal" data-p="${i}" data-k="ar" value="${esc(r.ar)}" aria-label="Arrière"></td><td><button type="button" class="danger small" data-pdel="${i}" aria-label="Supprimer la ligne">✕</button></td></tr>`).join('')}</tbody></table></div>`
    : '<p class="empty">Note tes pressions par conditions (sec, boue, chargé…) pour les retrouver au départ.</p>') +
    `<div class="row" style="margin-top:8px"><button type="button" class="ghost" id="padd">Ajouter une ligne</button></div>`;
}
$('press').addEventListener('change', e => {
  const i = e.target.dataset.p; if (i == null) return;
  const pr = S().pressions.map(r => ({ ...r })); pr[i][e.target.dataset.k] = e.target.value.trim(); Store.set('pressions', pr);
});
$('pconseil').addEventListener('click', e => {
  if (e.target.id !== 'padopt') return;
  const pc = pressionConseillee({ ...PROFIL_DEFAUT, ...S().profil }); if (!pc) return;
  Store.set('pressions', [...(S().pressions || []), { cond: `Conseillée sec (${fr(pc.total, 0)} kg)`, av: fr(pc.sec_av, 2), ar: fr(pc.sec_ar, 2) }, { cond: `Conseillée mouillé (${fr(pc.total, 0)} kg)`, av: fr(pc.mouille_av, 2), ar: fr(pc.mouille_ar, 2) }]);
  toast('Ligne ajoutée au tableau.');
});
$('press').addEventListener('click', e => {
  if (e.target.id === 'padd') { Store.set('pressions', [...(S().pressions || []), { cond: '', av: '', ar: '' }]); $('press').querySelector('tr:last-child input')?.focus(); }
  const d = e.target.dataset.pdel;
  if (d != null) { const avant = S().pressions; Store.set('pressions', avant.filter((_, i) => i !== +d)); toast('Ligne supprimée.', () => Store.set('pressions', avant)); }
});
$('vnom').addEventListener('change', () => Store.set('velo', { ...S().velo, nom: $('vnom').value.trim() }));
$('vkm').addEventListener('change', () => Store.set('velo', { ...S().velo, km: Math.max(0, +$('vkm').value || 0) }));
function finEnt() { entEdit = null; ['epiece', 'ekm', 'enote', 'ecout'].forEach(k => $(k).value = ''); $('edate').value = today(); $('esave').textContent = 'Enregistrer'; $('ecancel').hidden = true; }
$('ef').addEventListener('submit', () => {
  const type = $('etype').value, piece = $('epiece').value.trim();
  if (type === 'Pièce changée' && !piece) return $('epiece').focus();
  const kmAct = +S().velo?.km || 0;
  const km = $('ekm').value === '' ? (kmAct || '') : Math.max(0, +$('ekm').value);
  const modif = !!entEdit, base = modif ? S().entretien[entEdit] : { id: uid(), cree: new Date().toISOString() };
  Store.put('entretien', { velo: S().veloActif, ...base, type, piece, date: $('edate').value || today(), km, note: $('enote').value.trim(), cout: $('ecout').value === '' ? '' : +$('ecout').value });
  if (km !== '' && km > kmAct) Store.set('velo', { ...S().velo, km });
  finEnt(); toast(modif ? 'Intervention modifiée.' : 'Intervention enregistrée.');
});
$('ecancel').addEventListener('click', finEnt);
$('elist').addEventListener('click', e => {
  const { eedit, edel } = e.target.dataset;
  if (eedit) { const fv = document.querySelector('#v-velo details[data-vsec="noter"]'); if (fv) { fv.open = true; vOuvert = 'noter'; } const x = S().entretien[eedit]; entEdit = eedit; $('etype').value = x.type; $('epiece').value = x.piece || ''; $('edate').value = x.date; $('ekm').value = x.km ?? ''; $('enote').value = x.note || ''; $('ecout').value = x.cout ?? ''; $('esave').textContent = 'Enregistrer la modification'; $('ecancel').hidden = false; $('ef').scrollIntoView({ block: 'start' }); $('etype').focus(); }
  if (edel) { const x = S().entretien[edel]; Store.del('entretien', edel); toast('Intervention supprimée.', () => Store.put('entretien', x)); }
});

/* ---------- Paramètres ---------- */
// 3.17 : une carte par contenant (volume en gros, nombre en + / −, contenu en 3 boutons, ajout par modèles)
const CT_PRESETS = [['Bidon', 500], ['Bidon', 750], ['Bidon', 950], ['Flasque', 500], ['Poche à eau', 1500], ['Poche à eau', 2000], ['Autre', 500]];
const CT_CONT = [['plate', 'Eau'], ['elec', 'Pastilles'], ['energ', 'Énergétique']];
/* 4.7 (Vianney : « pourquoi pas 2 pastilles par bidon de 950 ? ») : sans dose choisie à la main (x.pp), les pastilles portent toute l'eau bue,
   bidons et eau plate, à 60 % du sodium perdu (traces de sel comprises), sans dépasser 1 pastille pour 500 ml, dosage courant des fabricants.
   eauPrevue = litres à boire sur la sortie : l'eau plate qu'on ne boira pas ne compte pas. */
var eauPrevue = Infinity;
const demi = n => Math.max(0.5, Math.round(2 * n) / 2);
function ppCt(x) {
  if (+x.pp) return +x.pp;
  const pris = contenants().filter(c => +c.n > 0 && +c.ml > 0 && (c.id === x.id || !(sortie.sans || []).includes(c.id))), vol = L => L.reduce((t, c) => t + c.n * c.ml / 1000, 0);
  const sale = vol(pris.filter(c => typeCt(c) === 'elec')) || x.ml / 1000, part = Math.max(1, Math.min(vol(pris), eauPrevue) / Math.min(sale, eauPrevue));
  const b = besoinsT(tempSortie()), mgL = PART_NA * 1000 * b.naH / (b.mlH || 1) * part;
  return demi(Math.min(x.ml / 500, x.ml / 1000 * mgL / (+S().profil?.mgp || PROFIL_DEFAUT.mgp)));
}
// un plein partiel reçoit des pastilles en proportion
const ppPlein = (x, v) => v >= x.ml / 1000 - 0.05 ? ppCt(x) : demi(ppCt(x) * v * 1000 / x.ml);
function iconeCt(nom) {
  const n = (nom || '').toLowerCase(), a = '<svg viewBox="0 0 52 52" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">';
  if (/poche|sac/.test(n)) return a + '<path d="M14 10h24a4 4 0 0 1 4 4v24a8 8 0 0 1-8 8H18a8 8 0 0 1-8-8V14a4 4 0 0 1 4-4z"/><path d="M26 10V4M22 4h8"/></svg>';
  if (/flasque|soft/.test(n)) return a + '<path d="M22 5h8v6h-8zM17 13q9-4 18 0l3 26a7 7 0 0 1-7 8H21a7 7 0 0 1-7-8z"/></svg>';
  return a + '<path d="M20 6h12v5H20zM18 11h16l2 6v27a3 3 0 0 1-3 3H19a3 3 0 0 1-3-3V17z"/><path d="M16 24h20" opacity=".5"/></svg>';
}
function renderContenants(garde) {
  if (!garde && $('ctlist').contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;
  const cts = contenants(), step = (i, k, v, nom) => `<span class="ctstep"><button type="button" data-ci="${i}" data-act="${k}-" aria-label="Moins de ${nom}">−</button><b>${v}</b><button type="button" data-ci="${i}" data-act="${k}+" aria-label="Plus de ${nom}">+</button></span>`;
  $('ctlist').innerHTML = `<p class="cttot"><b>${fr(Moteur.capacite(cts), 1)} L</b> au total</p>` + cts.map((x, i) => {
    const t = typeCt(x), g = x.g ?? Math.round(x.ml * 0.07);
    return `<div class="ctcard ct-${t}"><span class="ctico">${iconeCt(x.nom)}</span>
<label class="ctvol"><input type="number" inputmode="numeric" min="50" step="50" data-ci="${i}" data-ck="ml" value="${esc(x.ml)}" aria-label="Contenance de ${esc(x.nom)} en ml"><span>ml</span></label>
${step(i, 'n', esc(x.n), 'contenants')}
<input class="ctnom" type="text" data-ci="${i}" data-ck="nom" value="${esc(x.nom)}" aria-label="Nom du contenant">
<button type="button" class="ctdel" data-ci="${i}" data-act="del" aria-label="Supprimer ${esc(x.nom)}">✕</button>
<div class="ctchips" role="group" aria-label="Contenu">${CT_CONT.map(([k, l]) => `<button type="button" data-ci="${i}" data-act="c" data-v="${k}" aria-pressed="${t === k}" class="${k}">${l}</button>`).join('')}</div>
${t === 'elec' ? `<div class="ctopt">Pastilles par plein ${step(i, 'pp', nbPast(ppCt(x)), 'pastilles')}${+x.pp ? `<button type="button" class="ghost small" data-ci="${i}" data-act="ppauto">Revenir au nombre conseillé</button>` : ''}</div>` : ''}
${t === 'energ' ? `<label class="ctopt">Glucides par plein<input type="number" inputmode="numeric" min="0" step="5" data-ci="${i}" data-ck="g" value="${esc(g)}"> g${g / x.ml > 0.10 ? `<span class="ctwarn">${fr(g / x.ml * 100, 0)} % : très concentré, le ventre peut coincer au-delà de 10 %.</span>` : ''}</label>` : ''}
</div>`; }).join('') + `<div class="ctadd"><span>+ Ajouter</span>${CT_PRESETS.map(([n, ml], k) => `<button type="button" data-preset="${k}">${n === 'Autre' ? 'Autre' : `${n.replace(' à eau', '')} ${ml >= 1000 ? fr(ml / 1000, 1) + ' L' : ml}`}</button>`).join('')}</div>`;
}
const majCt = f => { const l = contenants().map(x => ({ ...x })); f(l); Store.set('profil', { ...PROFIL_DEFAUT, ...S().profil, contenants: l }); };
$('ctlist').addEventListener('change', e => {
  const { ci, ck } = e.target.dataset; if (ci == null || !ck) return;
  majCt(l => { const v = e.target.value; l[ci][ck] = ck === 'nom' ? (v.trim() || l[ci].nom) : Math.max(ck === 'g' ? 0 : 50, +v || 0); });
  renderContenants(true);
});
$('ctlist').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.preset != null) {
    const [nom, ml] = CT_PRESETS[+b.dataset.preset]; majCt(l => l.push({ id: uid(), nom: nom === 'Autre' ? 'Contenant' : nom, ml, n: 1, sel: false, contenu: 'plate' })); renderContenants(true);
    const ins = $('ctlist').querySelectorAll('.ctnom'); if (nom === 'Autre') ins[ins.length - 1]?.select(); else ins[ins.length - 1]?.closest('.ctcard').scrollIntoView({ block: 'nearest' }); return;
  }
  const i = +b.dataset.ci, a = b.dataset.act; if (!a) return;
  if (a === 'del') { const avant = contenants(); majCt(l => l.splice(i, 1)); renderContenants(true); toast('Contenant supprimé.', () => { majCt(l => l.splice(0, l.length, ...avant)); renderContenants(true); }); return; }
  majCt(l => { const x = l[i];
    if (a === 'n+') x.n = (+x.n || 0) + 1; if (a === 'n-') x.n = Math.max(0, (+x.n || 0) - 1);
    if (a === 'pp+') x.pp = ppCt(x) + 0.5; if (a === 'pp-') x.pp = Math.max(0.5, ppCt(x) - 0.5);
    if (a === 'c') { x.contenu = b.dataset.v; x.sel = x.contenu === 'elec'; if (x.contenu === 'energ' && x.g == null) x.g = Math.round(x.ml * 0.07); }
    if (a === 'ppauto') delete x.pp;
  });
  renderContenants(true); $('ctlist').querySelector(`[data-ci="${i}"][data-act="${a}"]${a === 'c' ? `[data-v="${b.dataset.v}"]` : ''}`)?.focus();
});

/* Produits caféinés : dose typique par type (préremplie, modifiable). Sources : EUFIC (expresso ~80 mg/60 ml,
   café filtre ~90 mg/200 ml, cola ~37 mg/355 ml, boisson énergisante ~80 mg/250 ml) ; gels, chewing-gums et comprimés : doses courantes du commerce. */
const CAF_TYPES = [['gel25', 'Gel caféiné 25 mg', 25], ['gel50', 'Gel caféiné 50 mg', 50], ['gel75', 'Gel caféiné 75 mg', 75], ['gel100', 'Gel caféiné 100 mg', 100],
  ['gum', 'Chewing-gum caféiné', 100], ['comp100', 'Comprimé 100 mg', 100], ['comp200', 'Comprimé 200 mg', 200], ['expresso', 'Expresso', 80], ['filtre', 'Café filtre (tasse)', 90],
  ['cola', 'Cola (canette 33 cl)', 35], ['energ', 'Boisson énergisante (25 cl)', 80], ['autre', 'Autre', null]];
$('p_caftype').innerHTML = CAF_TYPES.map(([v, n, mg]) => `<option value="${v}">${n}${mg && !/mg$/.test(n) ? ` (~${mg} mg)` : ''}</option>`).join('');
$('p_caftype').addEventListener('change', e => { // préremplit avant l'enregistrement du profil (même événement)
  const c = CAF_TYPES.find(x => x[0] === e.target.value); if (!c) return;
  if (c[2]) { $('p_cafmg').value = c[2]; $('p_cafnom').value = c[1].replace(/ \d+ mg$/, '').toLowerCase(); } else $('p_cafnom').value = '';
  $('cafnombox').hidden = c[0] !== 'autre';
});
const PCH = Object.keys(PROFIL_DEFAUT);
/* ---------- Eau et sodium par tranche de 5 °C ----------
   Courbe standard (relative à 10-15 °C) : la sudation augmente surtout au-dessus de 15 °C.
   Une case modifiée à la main = mesurée (m: true) ; les autres sont recalculées depuis la mesure la plus proche. */
// 3.12 : 4 tranches (libellé, milieu servant à l'interpolation, borne haute)
const BANDES = [['< 10', 5, 10], ['10 à 20', 15, 20], ['20 à 30', 25, 30], ['> 30', 35, Infinity]];
const COURBE = [0.9, 1.1, 1.8, 2.6], NA_PAR_ML = 1.0; // 3.43 : moyenne mesurée ~1 g de sodium par litre de sueur
function estimerSud(t) {
  // eau : depuis la ligne d'eau mesurée la plus proche (m), sinon 400 ml/h à 10-15 °C × « je transpire » ;
  // sodium : concentration de la ligne de sodium saisie la plus proche (mn), sinon 1 mg/ml × « traces de sel ».
  // La pesée mesure l'eau, pas le sel : les deux sont indépendants.
  const p = S().profil || {}, fe = { peu: 0.7, moyen: 1, beaucoup: 1.4 }[p.transp] || 1, fs = { non: 0.8, parfois: 1, souvent: 1.4 }[p.selv] || 1;
  const proche = (i, ok) => t.map((x, k) => ({ ...x, k })).filter(ok).reduce((a, b) => !a || Math.abs(b.k - i) < Math.abs(a.k - i) ? b : a, null);
  const ml = t.map((x, i) => { if (x.m && +x.ml > 0) return +x.ml; const j = proche(i, x => x.m && +x.ml > 0); return Math.round((j ? j.ml * COURBE[i] / COURBE[j.k] : 400 * fe * COURBE[i]) / 10) * 10; });
  return t.map((x, i) => {
    let na = +x.na;
    if (!x.mn) { const j = proche(i, x => x.mn && +x.ml > 0), conc = j ? j.na / ml[j.k] : NA_PAR_ML * fs; na = Math.round(ml[i] * conc / 10) * 10; }
    return { ml: ml[i], na, m: !!x.m, mn: !!x.mn };
  });
}
const sudT = () => { const t = S().profil?.sudT; return Array.isArray(t) && t.length === BANDES.length ? t : estimerSud(BANDES.map(() => ({ m: false }))); };
function besoinsT(T) {
  const t = sudT(), c = BANDES.map(b => b[1]);
  let i = c.findIndex(x => x >= T); if (i < 0) i = c.length - 1;
  const lin = k => i === 0 || T >= c.at(-1) ? +t[i][k] : +t[i - 1][k] + (+t[i][k] - +t[i - 1][k]) * (T - c[i - 1]) / (c[i] - c[i - 1]);
  // 4.11 : au-delà de 35 °C, on continue à la même pente jusqu'à 40 °C (avant : plus rien ne bougeait)
  const n = t.length - 1, val = k => T > c[n] ? +t[n][k] + Math.max(0, +t[n][k] - +t[n - 1][k]) * (Math.min(T, 40) - c[n]) / (c[n] - c[n - 1]) : lin(k);
  return { nom: `${fr(T, 0)} °C`, mlH: Math.round(val('ml')), naH: Math.round(val('na')) };
}
/* 4.6 (Vianney : « que les calculs s'adaptent à la température ») : température heure par heure, entre « Au plus froid » (vers 6 h)
   et « Température prévue » (vers 15 h). Sans « Au plus froid », une seule température, comme avant.
   eau(r) = litres à boire après r heures de roulage ; quand(L) = l'inverse. mlH et naH = moyennes sur la sortie. */
function tempA(heure) {
  const M = tempSortie(), v = $('tmin').value, m = v === '' ? M : Math.min(M, +v), h = ((heure % 24) + 24) % 24;
  const f = h >= 6 && h < 15 ? (1 - Math.cos(Math.PI * (h - 6) / 9)) / 2 : (1 + Math.cos(Math.PI * ((h + 24 - 15) % 24) / 15)) / 2;
  return m + (M - m) * f;
}
function besoinsSortie() {
  const c = chrono(), M = tempSortie(), p0 = besoinsT(M), d = debutSortie(), dep = d.getHours() + d.getMinutes() / 60;
  if (!c || !(c.roulage > 0)) return { ...p0, eau: h => h * p0.mlH / 1000, quand: L => L * 1000 / p0.mlH, haut: p0.mlH, bas: p0.mlH };
  const R = [0], E = [0]; let na = 0, tb = Infinity, th = -Infinity, ml = p0.mlH; const vus = new Map(), besoin = T => { const k = Math.round(T * 10); if (!vus.has(k)) vus.set(k, besoinsT(k / 10)); return vus.get(k); }; // au dixième de degré, pour ne pas ralentir
  for (let i = 1; i < c.R.length; i++) {
    const dr = c.R[i] - c.R[i - 1]; if (dr <= 0) continue; // en pause ou endormi : rien à compter
    const T = tempA(dep + (c.T[i] + c.T[i - 1]) / 2), b = besoin(T); tb = Math.min(tb, T); th = Math.max(th, T);
    ml = b.mlH; na += dr * b.naH; R.push(c.R[i]); E.push(E.at(-1) + dr * ml / 1000);
  }
  // lecture d'une courbe croissante, prolongée au dernier rythme au-delà de l'arrivée
  const lire = (X, Y, x, pente) => { if (x >= X.at(-1)) return Y.at(-1) + (x - X.at(-1)) * pente; if (x <= 0) return 0; let g = 0, i = X.length - 1; while (i - g > 1) { const m = (g + i) >> 1; if (X[m] >= x) i = m; else g = m; } const f = (x - X[i - 1]) / ((X[i] - X[i - 1]) || 1); return Y[i - 1] + f * (Y[i] - Y[i - 1]); };
  const a = fr(tb, 0), z = fr(th, 0);
  return { nom: a === z ? `${z} °C` : `${a} à ${z} °C`, mlH: E.at(-1) * 1000 / R.at(-1), naH: na / R.at(-1), bas: besoinsT(tb).mlH, haut: besoinsT(th).mlH,
    eau: h => lire(R, E, h, ml / 1000), quand: L => lire(E, R, L, 1000 / (ml || 1)) };
}
function tempSortie() { const v = $('temp').value; return v === '' ? 15 : +v; }
function condTemp(T) { return T < 10 ? 'froid' : T < 20 ? 'tempere' : 'chaud'; }
function renderSud() {
  { const t0 = sudT(), e = t0.some(x => x.m), n = t0.some(x => x.mn);
    $('sudchoixinfo').textContent = (e && n ? 'Tes valeurs saisies priment : ces deux choix ne servent plus.' : e ? 'Ton eau est mesurée : « Je transpire » ne sert plus.' : n ? 'Ton sodium est saisi : les traces de sel ne servent plus.' : ''); $('sudchoixinfo').hidden = !e && !n;
    $('p_transp').disabled = e; $('p_selv').disabled = n; $('sudrazbox').hidden = !e && !n; }
  if ($('sudtab').contains(document.activeElement)) return;
  const t = sudT(), T = tempSortie(), cur = BANDES.findIndex(b => T < b[2]);
  $('sudtab').innerHTML = `<table class="sudtab"><thead><tr><th>°C</th><th>Eau ml/h</th><th>Sodium mg/h</th></tr></thead><tbody>${t.map((x, i) =>
    `<tr${i === (cur < 0 ? t.length - 1 : cur) ? ' class="sudcur" title="Température de ta sortie"' : ''}><th>${BANDES[i][0]}</th>${['ml', 'na'].map(k => `<td${(k === 'ml' ? x.m : x.mn) ? ' class="m"' : ''}><input data-sud="${i}" data-k="${k}" type="number" inputmode="numeric" min="0" step="10" value="${x[k] ?? ''}" class="${(k === 'ml' ? x.m : x.mn) ? 'sudm' : 'sude'}" aria-label="${k === 'ml' ? 'Eau' : 'Sodium'} ${BANDES[i][0]} °C${(k === 'ml' ? x.m : x.mn) ? ', mesuré' : ', estimé'}"></td>`).join('')}</tr>`).join('')}</tbody></table>`;
}
$('sudtab').addEventListener('change', e => {
  const i = +e.target.dataset.sud, k = e.target.dataset.k; if (!k) return;
  const t = sudT().map(x => ({ ...x })); t[i] = { ...t[i], [k]: Math.max(0, +e.target.value || 0), [k === 'ml' ? 'm' : 'mn']: true };
  Store.set('profil', { ...S().profil, sudT: estimerSud(t) }); toast('Mesure enregistrée.'); return;
});
function migrerSud() {
  if (S().init && Array.isArray(S().profil?.contenants) && !S().profil.pp47) { // 4.7 : la dose s'enregistrait toute seule en choisissant « Pastilles » : on repart du nombre conseillé
    const p = S().profil; Store.set('profil', { ...p, pp47: true, contenants: p.contenants.map(({ pp, ...x }) => x) }); return true;
  }
  if (S().init && Array.isArray(S().profil?.sudT) && !S().profil.na1) { // 3.43 : sodium estimé recalculé avec 1 g/L (les mesures restent)
    const p = S().profil; Store.get().profil = { ...p, na1: true }; Store.set('profil', { ...Store.get().profil, sudT: estimerSud(p.sudT) }); return true;
  }
  if (S().init && S().profil && S().profil.mind == null) { // 3.19 : « km de plat pour 100 m de D+ » → « minutes ajoutées par 100 m de montée » (base 19 km/h)
    const p = S().profil, k = +p.kmd; Store.set('profil', { ...p, mind: k && k !== 1.5 ? Math.max(1, Math.round(k * 60 / 19)) : 5 }); return true;
  }
  if (S().init && S().profil && S().profil.caftype == null) { // 3.11 : type de produit caféiné ; un nom déjà saisi devient « Autre »
    const p = S().profil; Store.set('profil', { ...p, caftype: (p.cafnom || '').trim() ? 'autre' : 'gel100', cafnom: (p.cafnom || '').trim() || 'gel caféiné' }); return true;
  }
  { // 3.10.8 : 400 ml/h - 600 mg/h à 10-15 °C avait été marqué « mesuré » à tort (c'était la valeur par défaut) : repasse en estimé
    const p = S().profil, t = p?.sudT;
    if (Array.isArray(t) && !p.sudFix) {
      const seul = t.filter(x => x.m).length === 1 && t.length === 9 && t[3]?.m && +t[3].ml === 400 && +t[3].na === 600;
      Store.get().profil = { ...p, sudFix: true, sudT: seul ? estimerSud(t.map(x => ({ ...x, m: false, mn: false }))) : t };
      Store.set('profil', Store.get().profil); return true;
    }
  }
  { // 3.12 : tableau 9 tranches de 5 °C → 4 tranches ; une mesure va dans la tranche qui contient son milieu (moyenne si plusieurs)
    const p = S().profil, t = p?.sudT, MIL = [-2.5, 2.5, 7.5, 12.5, 17.5, 22.5, 27.5, 32.5, 37.5];
    if (Array.isArray(t) && t.length === 9) {
      const n = BANDES.map(() => ({ m: false, mn: false })), acc = BANDES.map(() => ({ ml: [], na: [] }));
      t.forEach((x, k) => { const b = BANDES.findIndex(B => MIL[k] < B[2]); if (x.m && +x.ml > 0) acc[b].ml.push(+x.ml); if (x.mn) acc[b].na.push(+x.na || 0); });
      const moy = a => Math.round(a.reduce((s, v) => s + v, 0) / a.length / 10) * 10;
      acc.forEach((a, b) => { if (a.ml.length) n[b] = { ...n[b], ml: moy(a.ml), m: true }; if (a.na.length) n[b] = { ...n[b], na: moy(a.na), mn: true }; });
      n.forEach((x, b) => { if (x.mn && !x.m) { const k = t.findIndex((y, j) => y.mn && BANDES.findIndex(B => MIL[j] < B[2]) === b); x.ml = +t[k].ml; } });
      Store.set('profil', { ...p, sudT: estimerSud(n) }); return true;
    }
  }
  if (!S().init || S().profil?.sudT) return false; // 3.10 : froid/tempéré/chaud → tableau par 5 °C ; valeurs changées = mesurées
  const p = S().profil || {}, t = BANDES.map(() => ({ m: false })), DEF = { froid: [400, 600, 0], tempere: [650, 1200, 1], chaud: [1000, 1500, 2] };
  for (const [k, [ml, na, i]] of Object.entries(DEF)) if (p['ml_' + k] != null && (+p['ml_' + k] !== ml || +p['na_' + k] !== na)) t[i] = { ml: +p['ml_' + k], na: +p['na_' + k] || 0, m: +p['ml_' + k] !== ml, mn: +p['na_' + k] !== na };
  Store.set('profil', { ...p, sudT: estimerSud(t) });
  return true;
}
['p_transp', 'p_selv'].forEach(id => $(id).addEventListener('change', () => setTimeout(() => Store.set('profil', { ...S().profil, sudT: estimerSud(sudT()) }))));
$('sudraz').addEventListener('click', () => { const avant = S().profil; Store.set('profil', { ...avant, sudT: estimerSud(sudT().map(x => ({ ...x, m: false, mn: false }))) }); toast('Tes mesures sont effacées, tout est estimé.', () => Store.set('profil', avant)); });
// contenants : liste à part, éditée dans Paramètres
function contenants() {
  const p = S().profil || {};
  if (Array.isArray(p.contenants)) return p.contenants;
  if (p.nbb != null || p.bidon != null || p.poche != null) return [{ id: 'c1', nom: 'Bidon', ml: +p.bidon || 950, n: p.nbb === '' || p.nbb == null ? 2 : +p.nbb, sel: true }, ...(+p.poche ? [{ id: 'c2', nom: 'Poche à eau', ml: +p.poche * 1000, n: 1, sel: false }] : [])];
  return CONTENANTS_DEFAUT.map(x => ({ ...x }));
}
function renderProfil() {
  const p = { ...PROFIL_DEFAUT, ...S().profil };
  PCH.forEach(k => { const el = $('p_' + k); if (document.activeElement !== el) el.value = p[k]; });
  $('cafnombox').hidden = p.caftype !== 'autre';
}
const LIBRES = ['caftype', 'prenom', 'transp', 'selv', 'nomp', 'typev', 'jante', 'carc', 'diam', 'cafnom', 'cafhab', 'fermnuit'], FACULT = ['pcy', 'pvel', 'pneu'];
function lireProfil() {
  const p = { contenants: contenants(), sudT: S().profil?.sudT, sudFix: S().profil?.sudFix, na1: S().profil?.na1, pp47: S().profil?.pp47, ctVerif: S().profil?.ctVerif }; PCH.forEach(k => { const v = $('p_' + k).value; p[k] = LIBRES.includes(k) ? v.trim() : v === '' ? PROFIL_DEFAUT[k] : Math.max(0, +v); });
  Store.set('profil', p); toast('Profil enregistré.');
}
$('pf').addEventListener('change', lireProfil);
$('vf').addEventListener('change', lireProfil);
$('vf2').addEventListener('change', lireProfil);
$('pdef').addEventListener('click', () => { const avant = S().profil; Store.set('profil', { ...PROFIL_DEFAUT, ...Object.fromEntries([...FACULT, 'typev', 'jint', 'diam', 'jante', 'carc'].map(k => [k, avant?.[k] ?? PROFIL_DEFAUT[k]])) }); toast('Valeurs de départ remises.', () => Store.set('profil', avant)); });
/* 3.49 : sauvegarde « presque automatique ». Pas de serveur : copies tournantes sur le téléphone
   (contre les fausses manips) + rappel d'envoi hors du téléphone via le partage Android. */
var SAUV_KEY = 'ultra-carnet:sauv', COPIES_KEY = 'ultra-carnet:copies', SAUV_JOURS = 7, SAUV_MODIFS = 20;
function sauvMeta() { try { return JSON.parse(localStorage.getItem(SAUV_KEY) || '{}'); } catch (e) { return {}; } }
function sauvSet(m) { try { localStorage.setItem(SAUV_KEY, JSON.stringify(m)); } catch (e) {} }
function sauvFaite() { sauvSet({ last: new Date().toISOString(), n: 0 }); renderSauv(); renderPtuiles(); }
function sauvDue() {
  const m = sauvMeta(); if (!S().init || !(m.n > 0)) return false;
  const ref = Date.parse(m.last || m.depuis || '') || Date.now();
  return m.n >= SAUV_MODIFS || Date.now() - ref >= SAUV_JOURS * 864e5;
}
Store.sub(() => { const m = sauvMeta(); m.n = (m.n || 0) + 1; if (!m.last && !m.depuis) m.depuis = new Date().toISOString(); sauvSet(m); });
function lireCopies() { try { return JSON.parse(localStorage.getItem(COPIES_KEY) || '[]'); } catch (e) { return []; } }
function copieDuJour() { // une copie par jour d'utilisation, 3 gardées
  if (!S().init) return; const c = lireCopies(); if (c[0]?.j === today()) return;
  c.unshift({ j: today(), d: (garderVelo(), Store.exporter()) });
  for (let k = 3; k > 0; k--) { try { localStorage.setItem(COPIES_KEY, JSON.stringify(c.slice(0, k))); break; } catch (e) {} }
}
const jourFr = iso => new Date(iso.length === 10 ? iso + 'T12:00' : iso).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
function nomSauv(ext) { return `vialtra-${((S().profil?.prenom || '').normalize('NFD').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase() + '-').replace(/^-$/, '')}${today()}.${ext}`; }
async function envoyerSauv() {
  const txt = (garderVelo(), Store.exporter());
  // Android Chrome ne partage pas le .json : on envoie un .txt (le même contenu, restaurable)
  const f = typeof File === 'function' ? new File([txt], nomSauv('txt'), { type: 'text/plain' }) : null;
  if (f && navigator.canShare?.({ files: [f] })) {
    try { await navigator.share({ files: [f], title: 'Sauvegarde Vialtra' }); sauvFaite(); toast('Sauvegarde faite.'); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([txt], { type: 'application/json' })); a.download = nomSauv('json');
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  sauvFaite();
}
function renderSauv() {
  const m = sauvMeta();
  $('savdern').textContent = m.last ? `Dernière sauvegarde : ${jourFr(m.last)}` : 'Aucune sauvegarde : tes données ne sont que sur ce téléphone.';
  $('savalerte').hidden = !sauvDue();
  const c = lireCopies();
  $('copies').innerHTML = c.length ? `<p class="hint">Copies automatiques sur ce téléphone :</p><div class="row">${c.map((x, i) => `<button type="button" class="ghost" data-copie="${i}">${i === 0 && x.j === today() ? "Aujourd\'hui" : jourFr(x.j)}</button>`).join('')}</div>` : '';
}
$('dl').addEventListener('click', envoyerSauv);
$('savalerte').addEventListener('click', e => { e.preventDefault(); envoyerSauv(); });
$('copies').addEventListener('click', e => {
  const b = e.target.closest('[data-copie]'); if (!b) return; const x = lireCopies()[+b.dataset.copie]; if (!x) return;
  try { restaurer(x.d, `Copie du ${jourFr(x.j)} restaurée.`); } catch (err) { toast('Copie illisible.'); }
});
// Restaurer puis recharger : sinon la sortie déjà en mémoire réécrirait par-dessus celle de la sauvegarde
var RESTAURE_KEY = 'ultra-carnet:restaure';
function restaurer(txt, msg) {
  const avant = S().init ? (garderVelo(), Store.exporter()) : null;
  Store.importer(txt);
  try { sessionStorage.setItem(RESTAURE_KEY, JSON.stringify({ msg, avant })); } catch (e) {}
  location.reload();
}
function finRestaurer() { // après le rechargement : message et retour en arrière possible
  try {
    const m = JSON.parse(sessionStorage.getItem(RESTAURE_KEY) || 'null'); sessionStorage.removeItem(RESTAURE_KEY);
    if (m) toast(m.msg, m.avant ? () => { Store.importer(m.avant); location.reload(); } : null);
  } catch (e) {}
}
copieDuJour(); renderSauv();
$('exp').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText((garderVelo(), Store.exporter())); sauvFaite(); toast('Données copiées.'); } catch (e) { toast('Copie impossible ici : utilise « Sauvegarder ».'); }
});
$('impf').addEventListener('change', async e => {
  const f = e.target.files?.[0]; if (!f) return;
  try { restaurer(await f.text(), 'Sauvegarde restaurée.'); }
  catch (err) { $('impmsg').textContent = 'Impossible de restaurer : ' + (err.message || 'fichier illisible.'); }
  e.target.value = '';
});
$('imptgo').addEventListener('click', () => {
  try { restaurer($('impt').value.trim(), 'Sauvegarde restaurée.'); }
  catch (err) { $('impmsg').textContent = 'Impossible de restaurer : ' + (err.message || 'texte illisible.'); }
});
$('wipe').addEventListener('click', () => { $('wipeconf').hidden = false; $('wipego').focus(); });
$('wipeno').addEventListener('click', () => { $('wipeconf').hidden = true; });
$('wipego').addEventListener('click', () => { Store.effacer(); try { localStorage.removeItem(CALC_KEY); localStorage.removeItem(COPIES_KEY); localStorage.removeItem(SAUV_KEY); localStorage.removeItem('ultra-carnet:cafeine'); } catch (e) {} $('wipeconf').hidden = true; location.hash = ''; route(); });
(async () => {
  try {
    if (navigator.storage?.persist) {
      const ok = await navigator.storage.persisted() || await navigator.storage.persist();
      $('persist').textContent = ok ? 'Le téléphone protège ces données : il ne les effacera pas pour faire de la place.' : "Le téléphone peut effacer ces données s'il manque de place. Installe l'appli sur l'écran d'accueil pour les protéger.";
    }
  } catch (e) {}
})();
if (!Store.ok()) toast("Ce navigateur bloque l'enregistrement : tes données seront perdues en fermant.");

/* ---------- Rendu ---------- */
// 3.14 : Paramètres, libellé dans la case (étiquette fixe en haut, unité courte à droite)
document.querySelectorAll('main .form > label, header .form > label').forEach(l => { // 3.20 : partout dans l'appli
  const ch = l.querySelector('input:not([type=file]):not([type=hidden]),select'), t = l.firstChild; if (!ch || !t || t.nodeType !== 3 || l.classList.contains('check')) return;
  const m = t.textContent.trim().match(/^(.*?)\s*\(([^)]{1,4})\)$/), sp = document.createElement('span'); sp.className = 'fll'; sp.textContent = m ? m[1] : t.textContent.trim(); l.replaceChild(sp, t); l.classList.add('fl');
  if (m) { const u = document.createElement('span'); u.className = 'unit'; u.textContent = m[2]; ch.after(u); l.classList.add('flu'); }
});
// 3.18 : Paramètres en cartes. Listes courtes → boutons ; nombres → + / − (le champ reste la source, on déclenche « change »)
const PAS = { pmax: [1], parr: [1], km: [10], dplus: [100, 500], v: [1], temp: [1], tmin: [1], ekm: [100], vkm: [100], pcy: [1, 70], pneu: [1, 40], pvel: [1, 12], glu: [5], cafmg: [5], jint: [1], mind: [1], fat: [1], arrc: [5], arre: [5], sieste: [5], lum_av: [0.5, 3], lum_ar: [0.5, 6], lum_fr: [0.5, 4], cafdebut: [0.5], cafint: [0.5], cafmax: [50], mgp: [50], gp: [5] };
document.querySelectorAll('label.fl').forEach(l => {
  const sel = l.querySelector('select'), inp = l.querySelector('input[type=number]');
  if (sel && sel.id !== 'p_caftype' && !sel.classList.contains('choixvelo') && (sel.options.length <= 4 || sel.id === 'ntag')) {
    const g = document.createElement('div'); g.className = 'segc'; g.setAttribute('role', 'group'); g.setAttribute('aria-label', l.querySelector('.fll').textContent);
    g.innerHTML = [...sel.options].map(o => `<button type="button" data-v="${o.value}">${esc(o.dataset.c || o.textContent)}</button>`).join('');
    g.addEventListener('click', e => { const b = e.target.closest('button'); if (!b || sel.disabled) return; sel.value = b.dataset.v; sel.dispatchEvent(new Event('input', { bubbles: true })); sel.dispatchEvent(new Event('change', { bubbles: true })); syncSeg(); });
    sel.after(g); sel.classList.add('segcache'); sel.tabIndex = -1; l.classList.add('flseg');
  }
  const pas = inp && (PAS[inp.id] || (inp.id.startsWith('p_') && PAS[inp.id.slice(2)]));
  if (pas) {
    const st = document.createElement('span'); st.className = 'ctstep flstep';
    st.innerHTML = `<button type="button" data-d="-1" aria-label="Moins">−</button><button type="button" data-d="1" aria-label="Plus">+</button>`;
    st.addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; e.preventDefault();
      const d = +b.dataset.d, mn = inp.min === '' ? -Infinity : +inp.min, mx = inp.max === '' ? Infinity : +inp.max;
      let v = inp.value === '' ? (pas[1] ?? Math.max(0, mn)) : +inp.value + d * pas[0]; if (inp.value === '' && d < 0) v = pas[1] ?? Math.max(0, mn);
      inp.value = Math.round(Math.min(mx, Math.max(mn, v)) * 100) / 100; inp.dispatchEvent(new Event('input', { bubbles: true })); inp.dispatchEvent(new Event('change', { bubbles: true })); });
    l.appendChild(st); l.classList.add('flst');
  }
});
// 3.20 : chaque rubrique (titre h2 et ce qui suit) devient une carte à picto, comme dans Paramètres
{ const IC = { plan: '<path d="M5 21V5l7 3 7-3v16"/><path d="M12 8v13"/>', pause: '<path d="M6 8h12l1 13H5z"/><path d="M9 8V6a3 3 0 0 1 6 0v2"/>', caf: '<path d="M4 9h12v5a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5z"/><path d="M16 10h2a2 2 0 0 1 0 4h-2M8 3v3M12 3v3"/>',
    hyp: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/>', note: '<path d="M5 3h10l4 4v14H5z"/><path d="M9 12h6M9 16h6"/>', outil: '<path d="M14 6a4 4 0 0 0 5 5l-9 9-3-3 9-9a4 4 0 0 0-2-2z"/>',
    piece: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2"/>', pneu: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/>', gps: '<path d="M12 21s-7-6-7-11a7 7 0 0 1 14 0c0 5-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/>' };
  const ico = t => /caf/i.test(t) ? 'caf' : /hypoth/i.test(t) ? 'hyp' : /pause|prendre/i.test(t) ? 'pause' : /plan/i.test(t) ? 'plan' : /pièce/i.test(t) ? 'piece' : /pression/i.test(t) ? 'pneu' : /intervention/i.test(t) ? 'outil' : /gps/i.test(t) ? 'gps' : 'note';
  ['v-calcul', 'v-notes', 'v-velo'].forEach(id => {
    const w = document.querySelector(`#${id} main .wrap`); let card = null;
    [...w.children].forEach(el => {
      if (el.tagName === 'H2') { card = document.createElement('div'); card.className = 'rcard'; card.innerHTML = `<div class="rch"><svg viewBox="0 0 24 24" aria-hidden="true">${IC[ico(el.textContent)]}</svg><b></b></div>`; card.querySelector('b').textContent = el.textContent; el.replaceWith(card); return; }
      if (card) card.appendChild(el);
    });
  });
  document.addEventListener('toggle', e => { const d = e.target; if (d.classList?.contains('xvig') && d.open) document.querySelectorAll('details.xvig').forEach(x => { if (x !== d) x.open = false; }); }, true);
  // 3.76 : Nouvelle note est une vignette (index.html), plus de carte
}
// 3.23 : petit « i » à toucher dans une case (data-info), texte affiché seulement à la demande
document.querySelectorAll('label.fl[data-info], .rch[data-info]').forEach(l => {
  const b = document.createElement('button'), t = document.createElement('span');
  b.type = 'button'; b.className = 'info'; b.textContent = 'i'; b.setAttribute('aria-label', 'Explication'); b.setAttribute('aria-expanded', 'false');
  t.className = 'infob'; t.hidden = true; t.textContent = l.dataset.info;
  b.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); t.hidden = !t.hidden; b.setAttribute('aria-expanded', String(!t.hidden)); });
  const tt = l.querySelector('.fll, b'); tt.append(b); (l.classList.contains('rch') ? l : tt).after(t);
});
// 3.45 : Profil en vignettes. Chaque carte s'ouvre seule (retour Android = retour à la grille), le reste est masqué.
var profilSub = null, PSEC, PSEC_PLUS = [];
PSEC = [];
{ const w = document.querySelector('#v-reglages main .wrap'), cards = [...w.querySelectorAll('.rcard')], titre = c => c.querySelector('.rch b')?.firstChild?.textContent.trim();
  const mk = (t, svg, nodes) => { const c = document.createElement('div'); c.className = 'rcard'; c.innerHTML = `<div class="rch"><svg viewBox="0 0 24 24" aria-hidden="true">${svg}</svg><b>${t}</b></div>`; nodes[0].before(c); nodes.forEach(n => c.appendChild(n)); return c; };
  const ct = mk('Mes contenants', '<path d="M9 3h6v3H9zM8 6h8l1 4v10a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V10z"/>', [$('ctlist')]);
  { const h = ct.querySelector('.rch'), b = document.createElement('button'), t = document.createElement('span');
    b.type = 'button'; b.className = 'info'; b.textContent = 'i'; b.setAttribute('aria-label', 'Explication'); b.setAttribute('aria-expanded', 'false');
    t.className = 'infob'; t.hidden = true; t.textContent = "Eau plate : elle remplace l'eau perdue, mais pas le sel ni l'énergie.\nPastilles (électrolytes) : de l'eau avec du sodium, sans sucre (ou très peu). Elles compensent le sel perdu en transpirant.\nÉnergétique : de l'eau avec du sucre, souvent un peu de sodium. Elle apporte de l'eau et des glucides ; l'appli déduit ces glucides de ce que tu dois manger, mais ne compte pas son sodium.\n* Boire seulement de l'eau plate sur une longue sortie peut provoquer crampes et nausées.";
    b.addEventListener('click', e => { e.preventDefault(); t.hidden = !t.hidden; b.setAttribute('aria-expanded', String(!t.hidden)); });
    h.querySelector('b').append(b); h.after(t); }
  const sv = mk('Sauvegarde', '<path d="M12 3v12M7 10l5 5 5-5M5 21h14"/>', [...w.children].filter(n => n.matches('.panel, #wipeconf') || n.querySelector?.('#wipe') || n.querySelector?.('#ver')));
  { // 3.88 : Notes et Vélo ne sont plus des pages, une vignette chacun dans Profil
    const carte = (t, svg, nodes) => { const c = document.createElement('div'); c.className = 'rcard'; c.innerHTML = `<div class="rch"><svg viewBox="0 0 24 24" aria-hidden="true">${svg}</svg><b>${t}</b></div>`; nodes.forEach(n => c.appendChild(n)); sv.before(c); return c; };
    const sous = (d, t) => { d.className = 'plus'; d.removeAttribute('open'); d.querySelector('summary b')?.replaceWith(document.createTextNode(t)); return d; };
    const vf = document.createElement('div'); vf.className = 'form'; vf.append($('vchoixbox'), $('vkm').closest('label')); $('vnom').closest('label').hidden = true;
    const ent = carte('Entretien', '<path d="M14 6a4 4 0 0 0 5 5l-9 9-3-3 9-9a4 4 0 0 0-2-2z"/>', [vf, $('vsuivis'), sous(document.querySelector('details[data-vsec="noter"]'), 'Noter autre chose'), sous(document.querySelector('details[data-vsec="histo"]'), 'Historique')]);
    const nl = document.querySelector('details[data-nsec="list"]');
    const nt = carte('Notes', '<path d="M5 3h10l4 4v14H5z"/><path d="M9 12h6M9 16h6"/>', [$('nf'), sous(nl, 'Mes notes')]);
    PSEC_PLUS = [{ k: 'ent', c: ent, t: 'Entretien' }, { k: 'notes', c: nt, t: 'Notes' }];
  }
  w.querySelectorAll(':scope > h2').forEach(h => h.hidden = true);
  const K = { 'Moi': 'moi', 'Sudation': 'sud', 'Carburant': 'energ', 'Caféine': 'caf', 'Vélos': 'velos', 'Temps': 'temps', 'Lumières': 'lum' };
  cards.forEach(c => { const k = K[titre(c)]; if (k) PSEC.push({ k, c, t: titre(c), svg: c.querySelector('.rch svg').innerHTML }); });
  PSEC.splice(PSEC.findIndex(p => p.k === 'temps'), 0, { k: 'cont', c: ct, t: 'Contenants', svg: ct.querySelector('.rch svg').innerHTML });
  PSEC_PLUS.forEach(p => PSEC.push({ ...p, svg: p.c.querySelector('.rch svg').innerHTML }));
  PSEC.push({ k: 'save', c: sv, t: 'Sauvegarde', svg: sv.querySelector('.rch svg').innerHTML });
  // 3.57 : comme la Checklist, vignettes repliables sur une page, une seule ouverte
  PSEC.forEach(p => { const d = document.createElement('details'); d.className = 'vignette pvig'; d.dataset.psec = p.k; d.innerHTML = `<summary><b>${esc(p.t)}</b><span></span></summary>`; p.c.before(d); d.appendChild(p.c);
    const b = p.c.querySelector('.rch b'), inf = b?.querySelector('button.info'); if (inf) { [...b.childNodes].forEach(n => n.nodeType === 3 && n.remove()); p.c.querySelector('.rch').classList.add('rchi'); } else p.c.querySelector('.rch').hidden = true;
    p.d = d; });
  w.addEventListener('toggle', e => { const d = e.target; if (d.classList?.contains('pvig') && d.open) PSEC.forEach(p => { if (p.d !== d) p.d.open = false; }); }, true);
  w.addEventListener('toggle', e => { const d = e.target; if (d.dataset?.psec === 'cont' && !d.open && S().profil?.ctVerif) Store.set('profil', { ...S().profil, ctVerif: false }); }, true); // 3.87 : vu une fois, plus à vérifier
}
/* 3.63 : état « Sortie validée » ; toute modification repasse en « Valider les changements » ; « Nouvelle sortie » repart de zéro. */
if (sortie.valide === undefined) sortie.valide = !!sortie.remplie;
function majValide() {
  const b = $('svalide'); b.disabled = !!sortie.valide; b.classList.toggle('ok', !!sortie.valide);
  b.textContent = sortie.valide ? '✓ Sortie validée' : sortie.remplie ? 'Valider les changements' : 'Valider ma sortie';
}
function viderSortie() {
  sortie = { terrain: sortie.terrain, remplie: false, valide: false, sans: sortie.sans, lieu: sortie.lieu }; memoSortie();
  $('km').value = ''; $('dplus').value = ''; $('rav').value = ''; $('cafsieste').value = ''; $('parr').value = 5; $('sdate').value = today(); $('cafdep').value = '08:00'; $('temp').value = 15; $('cafon').checked = false;
  memoCalc(); Store.set('coches', {}); chgCle = null; osmMsg = ''; majValide();
}
{ const n = document.createElement('button'); n.type = 'button'; n.id = 'snouv'; n.className = 'ghost small snouv'; n.textContent = 'Nouvelle sortie'; $('svalide').after(n);
  const modif = e => { if (e.target.closest?.('#snouv, #svalide') || !sortie.valide) return; sortie.valide = false; memoSortie(); majValide(); };
  $('sf').addEventListener('input', modif); $('sf').addEventListener('change', modif); $('sf').addEventListener('click', e => { if (e.target.closest('.segc button, #osmoubli')) modif(e); });
  n.addEventListener('click', () => { const undo = photoSortie(); viderSortie(); majPlan(); SSEC.forEach((s, i) => s.c.open = i === 0); scrollTo(0, 0); toast('Sortie remise à zéro.', undo); });
  majValide();
}
/* 3.53 : Ma sortie présentée comme la Checklist : vignettes repliables sur la même page, une seule ouverte.
   Estimation en haut, « Valider ma sortie » en bas, bord rouge « À remplir » s'il manque de quoi calculer. */
var SSEC = [], sAuto = true;
{ const f = $('sf'), carte = t => [...f.querySelectorAll(':scope > .rcard')].find(c => c.querySelector('.rch b')?.textContent.trim() === t);
  const grp = (k, t, nodes) => { const d = document.createElement('details'); d.className = 'vignette svig'; d.dataset.ssec = k; d.innerHTML = `<summary><b>${t}</b><span></span></summary>`; nodes[0].before(d); nodes.forEach(n => d.appendChild(n)); /* une seule carte dans la vignette : son titre fait doublon, quel que soit son texte */ const H = d.querySelectorAll('.rch'); H.forEach(h => { if (H.length === 1 || h.querySelector('b')?.textContent.trim() === t) h.hidden = true; }); SSEC.push({ k, t, c: d }); };
  const gpx = carte('Trace GPX'), par = carte('Parcours'), qd = carte('Date et météo'), sac = carte('Boissons et caféine');
  gpx.style.marginTop = '';
  { const w = document.createElement('div'); w.className = 'wide'; w.appendChild($('slieu')); qd.querySelector('.form').appendChild(w); }
  grp('parcours', 'Parcours', [gpx, $('osmbox'), par]);
  grp('quand', 'Date et météo', [qd]);
  grp('sac', 'Boissons', [sac]);
  $('cafon').addEventListener('change', () => { renderPtuiles(); calc(); });
  const est = f.querySelector('.nuitbox'); est.classList.add('sest'); f.prepend(est);
  f.addEventListener('toggle', e => { const d = e.target; if (d.classList?.contains('svig') && d.open) SSEC.forEach(s => { if (s.c !== d) s.c.open = false; }); }, true);
  f.addEventListener('input', () => renderStuiles()); f.addEventListener('change', () => renderStuiles());
  renderStuiles();
}
function ouvrirSortie() {}
/* ---------- 3.80 : historique des sorties et bilan de fin de sortie ----------
   « Valider ma sortie » garde la sortie (mise à jour si on revalide). Après l'heure d'arrivée prévue, l'accueil propose le bilan :
   vitesse moyenne de roulage, bu et mangé (moins / comme prévu / plus), ressenti. La vitesse nourrit le modèle de durée (refsModele).
   Eau et glucides : jamais de changement automatique ; après 3 sorties au même écart, une proposition à accepter ou refuser. */
{ // migration : les sorties de référence non « 5 h » (v3.78-3.79) passent dans l'historique
  const st = S(); let bouge = false;
  (st.velos || []).forEach(vv => { const autres = (vv.refs || []).filter(r => !estBase(r)); if (!autres.length) return; bouge = true;
    st.hist = [...(st.hist || []), ...autres.map(r => ({ id: uid(), src: r.src === 'gpx' ? 'gpx' : 'estim', nom: r.nom || '', date: today(), act: 'gravel', velo: vv.id, km: r.km || 0, dp: r.dp || 0, bilan: { h: r.h, vPlat: r.v, moy: r.km ? Math.round(r.km / r.h * 10) / 10 : 0, km: r.km || 0 } }))];
    vv.refs = (vv.refs || []).filter(estBase); });
  if (bouge) { Store.set('velos', st.velos); Store.set('hist', st.hist); }
}
var histTout = false, bilanId = null, BIL = {};
const finPrevue = e => { const [y, mo, j] = String(e.date).split('-').map(Number), [hh, mm] = String(e.dep || '08:00').split(':').map(Number); return new Date(y, mo - 1, j, hh, mm || 0).getTime() + (e.prev?.hTot || 0) * 3600e3; };
function bilanAttendu() { return (S().hist || []).find(e => !e.src && !e.bilan && !e.passe && e.prev && finPrevue(e) < Date.now()); }
function enregistrerSortie() {
  const km = +$('km').value || 0; if (!km) return;
  const c = chrono(); if (!sortie.hid) { sortie.hid = uid(); memoSortie(); }
  let H = [...(S().hist || [])], i = H.findIndex(x => x.id === sortie.hid), old = H[i] || {};
  // 3.87 (revue) : une sortie qui a un bilan, a été passée, ou change de date, n'est jamais écrasée : on en crée une nouvelle
  if (i >= 0 && (old.bilan || old.passe || old.date !== ($('sdate').value || today()))) { sortie.hid = uid(); memoSortie(); i = -1; old = {}; }
  const e = { id: sortie.hid, date: $('sdate').value || today(), dep: $('cafdep').value || '08:00', act: sortie.terrain, velo: enVelo() ? S().veloActif : null, km, dp: +$('dplus').value || 0, temp: tempSortie(),
    prev: { v: +$('v').value || 0, hRoul: c?.roulage || 0, hTot: c?.total || 0, eauL: dernierCalc?.b?.eauL || 0, portions: dernierCalc?.b?.pieces || 0, glu: +S().profil?.glu || 0, gp: +S().profil?.gp || 30, ct: (() => { const c = contenants().find(x => !(sortie.sans || []).includes(x.id) && +x.n > 0 && +x.ml > 0); return c ? { nom: c.nom || 'Bidon', ml: +c.ml } : { nom: 'Bidon', ml: 750 }; })() }, bilan: old.bilan || null, passe: old.passe || false };
  if (i >= 0) H[i] = e; else H.unshift(e);
  Store.set('hist', H);
}
$('svalide').addEventListener('click', () => enregistrerSortie());
const BU = [['moins', 'Moins'], ['prevu', 'Comme prévu'], ['plus', 'Plus']], RESS = [['bien', 'Bien'], ['mou', 'Coup de mou'], ['ventre', 'Ventre'], ['soif', 'Soif']];
const dCourt = s => { const [y, m, d] = String(s).split('-').map(Number); return y ? new Date(y, m - 1, d).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', ...(y !== new Date().getFullYear() ? { year: 'numeric' } : {}) }) : ''; };
const segB = (k, cur) => `<div class="bseg" data-bk="${k}">${BU.map(([v, t]) => `<button type="button" data-bv="${v}" aria-pressed="${cur === v}">${t}</button>`).join('')}</div>`;
function propositions() {
  return []; // 3.88 : plus de comptage de ce qui a été bu et mangé, donc plus de proposition d'ajustement
  const p = { ...PROFIL_DEFAUT, ...S().profil }, vu = S().propVu || {}, out = [];
  const H = (S().hist || []).filter(e => !e.src && e.bilan).sort((x, y) => (y.date || '').localeCompare(x.date || ''));
  const t3 = H.filter(e => e.bilan.mange).slice(0, 3);
  if (t3.length === 3) {
    const cle = 'glu:' + t3[0].id;
    if (!vu[cle] && t3.every(e => e.bilan.mange === 'moins') && +p.glu > 40) out.push({ cle, txt: `Tes 3 dernières sorties : mangé moins que prévu. Passer de ${p.glu} à ${+p.glu - 5} g de glucides par heure ?`, f: () => ({ glu: +p.glu - 5 }) });
    if (!vu[cle] && t3.every(e => e.bilan.mange === 'plus') && +p.glu < 90) out.push({ cle, txt: `Tes 3 dernières sorties : mangé plus que prévu. Passer de ${p.glu} à ${+p.glu + 5} g de glucides par heure ?`, f: () => ({ glu: +p.glu + 5 }) });
  }
  const tr = t => t < 10 ? 0 : t < 20 ? 1 : t < 30 ? 2 : 3, TR = ['sous 10 °C', 'entre 10 et 20 °C', 'entre 20 et 30 °C', 'au-dessus de 30 °C'];
  if (H.some(e => e.bilan.bu) && !sudT().some(x => x.m)) { // seulement si l'eau n'est pas mesurée par pesée
    const b = tr(H.find(e => e.bilan.bu).temp ?? 15), w = H.filter(e => e.bilan.bu && tr(e.temp ?? 15) === b).slice(0, 3), ord = ['peu', 'moyen', 'beaucoup'], j = ord.indexOf(p.transp), nom = { peu: 'peu', moyen: 'moyennement', beaucoup: 'beaucoup' };
    const cle = 'eau:' + (w[0]?.id || '');
    if (w.length === 3 && !vu[cle]) {
      if (w.every(e => e.bilan.bu === 'moins' && !(e.bilan.ress || []).includes('soif')) && j > 0) out.push({ cle, txt: `Tes 3 dernières sorties ${TR[b]} : bu moins que prévu, sans soif. Passer « Je transpire » de ${nom[p.transp]} à ${nom[ord[j - 1]]} ?`, f: () => ({ transp: ord[j - 1] }) });
      if (w.every(e => e.bilan.bu === 'plus' && (e.bilan.ress || []).includes('soif')) && j < 2) out.push({ cle, txt: `Tes 3 dernières sorties ${TR[b]} : bu plus que prévu et soif quand même. Passer « Je transpire » de ${nom[p.transp]} à ${nom[ord[j + 1]]} ?`, f: () => ({ transp: ord[j + 1] }) });
    }
  }
  return out;
}
function renderHist() {
  const el = $('histc'); if (!el) return;
  const H = [...(S().hist || [])].sort((x, y) => (y.date || '').localeCompare(x.date || '')), att = bilanAttendu();
  const cible = H.find(e => e.id === bilanId) || att;
  let html = '';
  if (cible) {
    const pv = cible.prev || {}, ct = pv.ct || { nom: 'Bidon', ml: 750 }, gp = pv.gp || 30, porP = Math.round(pv.portions || 0), eauP = Math.round((pv.eauL || 0) * 1000 / ct.ml);
    const B = BIL[cible.id] || (BIL[cible.id] = { ress: [], groupe: false, ...(cible.bilan || {}),  });
    const ligne = (k, val, unite, total) => `<div class="bq"><span class="bqn">${unite}</span>${val == null ? `<span class="bqv nsp">Je ne sais plus</span><button type="button" class="lien" data-bns="${k}">Remettre</button>` : `<button type="button" class="ghost small" data-bq="${k}" data-bd="-1" aria-label="Moins">−</button><span class="bqv"><b>${val}</b> <small>${total}</small></span><button type="button" class="ghost small" data-bq="${k}" data-bd="1" aria-label="Plus">+</button><button type="button" class="lien" data-bns="${k}">Je ne sais plus</button>`}</div>`;
    const ctN = ct.nom.toLowerCase();
    html += `<div class="bilan" data-bid="${cible.id}"><p class="btit">Bilan du ${dCourt(cible.date)} · ${fr(cible.km, 0)} km</p>
      <div class="form"><label class="fl flu"><span class="fll">Vitesse moyenne, hors pauses</span><input id="bmoy" type="text" inputmode="decimal" placeholder="${pv.hRoul ? fr(cible.km / pv.hRoul) : ''}" value="${B.moy ? esc(String(B.moy).replace('.', ',')) : ''}"><span class="unit">km/h</span></label>
<input id="bkm" type="hidden" value="${B.km ? esc(String(B.km)) : cible.km}"></div>
      <div class="bseg b2" data-bk="groupe"><button type="button" data-bv="0" aria-pressed="${!B.groupe}">Seul</button><button type="button" data-bv="1" aria-pressed="${!!B.groupe}">En groupe</button></div>
      <p class="lbl">Ressenti</p><div class="bchips">${RESS.map(([v, t]) => `<button type="button" data-br="${v}" aria-pressed="${B.ress.includes(v)}">${t}</button>`).join('')}</div>
      <input type="checkbox" id="bign" hidden${B.ign ? ' checked' : ''}>
      <div class="row"><button type="button" id="bsave">Valider le bilan</button><button type="button" class="ghost" id="bpass">${cible.bilan ? 'Annuler' : 'Passer'}</button></div></div>`;
  }
  html += propositions().map((p, i) => `<div class="prop"><p>${esc(p.txt)}</p><div class="row"><button type="button" class="small" data-pok="${i}">Oui</button><button type="button" class="ghost small" data-pno="${i}">Non</button></div></div>`).join('');
  const L = histTout ? H : H.slice(0, 20);
  html += L.map(e => { const b = e.bilan, an = ACTIVITES[e.act]?.nom || ANCIENNES[e.act] || '', act = an.charAt(0).toUpperCase() + an.slice(1);
    const l2 = e.src ? `${e.src === 'gpx' ? 'GPX' : 'Estimation'} · ${fr(b.moy || b.km / b.h)} km/h en ${hm(b.h)}${e.fictif ? ' · heures sans doute fictives' : ''}<span class="htog"><button type="button" data-htog="groupe" data-hid="${e.id}" aria-pressed="${!!b.groupe}">En groupe</button><button type="button" data-htog="ign" data-hid="${e.id}" aria-pressed="${!!b.ign}">Ne pas compter</button></span>`
      : b ? [b.moy ? fr(b.moy) + ' km/h' + (b.groupe ? ' en groupe' : '') : '', (b.ress || []).map(r => (RESS.find(x => x[0] === r) || [, ''])[1]).join(', '), b.ign ? 'non comptée' : ''].filter(Boolean).join(' · ')
      : (e.prev && finPrevue(e) < Date.now() ? `<button type="button" class="lien" data-hbil="${e.id}">Faire le bilan</button>` : 'Prévue');
    return `<div class="hrow"><span><b>${dCourt(e.date)}</b> · ${esc(act || e.nom || '')}${e.km ? ` · ${fr(e.km, 0)} km` : ''}${e.dp ? ` · ${fr(e.dp, 0)} m D+` : ''}<small>${l2}${b && !e.src ? ` · <button type="button" class="lien" data-hbil="${e.id}">modifier</button>` : ''}</small></span><button type="button" class="ghost small" data-hdel="${e.id}" aria-label="Supprimer">✕</button></div>`; }).join('')
    || '<p class="hint">Valide ta sortie : elle s\'ajoute ici. Après, ton bilan affine les prochaines.</p>';
  if (H.length > 20) html += `<button type="button" class="ghost small" id="htout">${histTout ? 'Voir moins' : `Voir plus (${H.length - 20})`}</button>`;
  el.innerHTML = html;
  { const imp = (S().hist || []).some(e => e.src === 'gpx'), ib = document.querySelector('[data-hinfo]'); // 3.83 : aide en clair tant que rien n'est importé
    if ($('histaide')) $('histaide').hidden = imp; if (ib) ib.hidden = !imp; if (!imp && $('histinfo')) $('histinfo').hidden = true; }
}
{ const d = document.createElement('details'); d.className = 'vignette svig'; d.dataset.ssec = 'hist'; d.innerHTML = '<summary><b>Mes sorties</b><span></span></summary><div id="histc"></div>';
  { const sep = document.createElement('p'); sep.className = 'histsep'; sep.innerHTML = 'Historique<button type="button" class="info" aria-label="Explication" aria-expanded="false">i</button>';
    const aide = document.createElement('p'); aide.className = 'infob'; aide.hidden = true;
    aide.textContent = "Tes sorties passées apprennent à l'appli à quelle vitesse tu roules selon la durée. Ton heure d'arrivée, ton eau et ta nourriture sont alors mieux estimées.\nAjoute des sorties courtes et longues, faites en solo.";
    sep.querySelector('button').addEventListener('click', e => { aide.hidden = !aide.hidden; e.currentTarget.setAttribute('aria-expanded', String(!aide.hidden)); });
    $('snouv').after(sep); sep.after(aide, d); } SSEC.push({ k: 'hist', t: 'Mes sorties', c: d });
  { // 3.81 : l'import d'une sortie passée quitte Profil et vient sous la liste, distinct de la trace à suivre
    const l = document.createElement('label'); l.className = 'btnfich'; l.id = 'histgpx'; l.textContent = '+ Ajouter une sortie passée (GPX)';
    const inp = $('calgpx'), info = $('calinfo'); inp.classList.add('cache'); l.appendChild(inp); d.appendChild(l); info.textContent = ''; d.appendChild(info); $('vrgpx').remove();
    l.insertAdjacentHTML('afterend', `<button type="button" class="info" data-hinfo aria-label="Explication">i</button><p class="histaide" id="histaide">Récupère tes sorties sur le site de Strava (pas l'appli) : menu ⋯, Export GPX.<br>5 ou 6 sorties en solo, de durées variées, suffisent.</p><p class="infob" id="histinfo" hidden>Tu peux choisir plusieurs fichiers d'un coup. Strava : exporte le GPX depuis le site web (menu ⋯ de l'activité, « Exporter en GPX »), pas depuis l'appli. Komoot : les GPX n'ont souvent que le tracé, sans heures, et sont alors refusés.</p>`); }
  ['input', 'change'].forEach(t => d.addEventListener(t, e => e.stopPropagation())); // le bilan ne modifie pas la sortie en cours
  d.addEventListener('input', e => { const bil = e.target.closest('.bilan'), B = bil && BIL[bil.dataset.bid]; if (!B) return; if (e.target.id === 'bmoy') B.moy = e.target.value; if (e.target.id === 'bkm') B.km = e.target.value; if (e.target.id === 'bign') B.ign = e.target.checked; });
  d.addEventListener('change', e => { const bil = e.target.closest('.bilan'), B = bil && BIL[bil.dataset.bid]; if (B && e.target.id === 'bign') B.ign = e.target.checked; });
  d.addEventListener('toggle', () => { if (d.open) SSEC.forEach(s => { if (s.c !== d) s.c.open = false; }); });
  d.addEventListener('click', e => {
    const t = e.target, bil = t.closest('.bilan'), B = bil ? BIL[bil.dataset.bid] : null;
    if (B && t.dataset.bv) { B.groupe = t.dataset.bv === '1'; renderHist(); return; }
    if (B && t.dataset.bq) { const k = t.dataset.bq; B[k] = Math.max(0, (B[k] || 0) + +t.dataset.bd); renderHist(); return; }
    if (B && t.dataset.bns) { const k = t.dataset.bns, e2 = (S().hist || []).find(x => x.id === bil.dataset.bid), pv = e2?.prev || {}, ct = pv.ct || { ml: 750 };
      B[k] = B[k] == null ? (k === 'por' ? Math.round(pv.portions || 0) : Math.round((pv.eauL || 0) * 1000 / ct.ml)) : null; renderHist(); return; }
    if (B && t.dataset.br) { const v = t.dataset.br; B.ress = B.ress.includes(v) ? B.ress.filter(x => x !== v) : [...B.ress, v]; renderHist(); return; }
    if (t.id === 'bsave') {
      const H = [...(S().hist || [])], e2 = H.find(x => x.id === bil.dataset.bid), moy = +String($('bmoy').value).replace(',', '.'), km = +String($('bkm').value).replace(/\s/g, '').replace(',', '.') || e2.km;
      if (!(moy > 2 && moy < 80)) { $('bmoy').focus(); return toast('Indique ta vitesse moyenne.'); }
      const h = km / moy, act = ACTIVITES[e2.act] || activite(), pf = { ...PROFIL_DEFAUT, ...S().profil }, dp = e2.dp * (e2.km ? km / e2.km : 1);
      let lo = 1, hi = 80; for (let n = 0; n < 30; n++) { const m = (lo + hi) / 2; if (tempsRoulage(km, m, dp, prTemps(pf, m, act), null, 0) > h) lo = m; else hi = m; }
      const pv = e2.prev || {}, ct = pv.ct || { ml: 750 }, ecart = (r, p) => r == null || !(p > 0) ? null : r < 0.85 * p ? 'moins' : r > 1.15 * p ? 'plus' : 'prevu';
      const eauL = B.eau == null ? null : B.eau * ct.ml / 1000;
      e2.bilan = { moy, km, h: Math.round(h * 100) / 100, vPlat: Math.round(lo * 10) / 10, groupe: !!B.groupe, por: B.por ?? null, eau: B.eau ?? null, eauL, mange: B.por != null ? ecart(B.por, pv.portions) : null, bu: B.eau != null ? ecart(eauL, pv.eauL) : null, ress: B.ress, ign: $('bign').checked, le: new Date().toISOString() };
      delete BIL[e2.id]; bilanId = null; Store.set('hist', H); toast('Bilan enregistré.'); return;
    }
    if (t.id === 'bpass') { const H = [...(S().hist || [])], e2 = H.find(x => x.id === bil.dataset.bid); if (!e2.bilan) e2.passe = true; delete BIL[e2.id]; bilanId = null; Store.set('hist', H); return; }
    if (t.dataset.hbil) { bilanId = t.dataset.hbil; renderHist(); d.scrollIntoView({ block: 'start' }); return; }
    if (t.dataset.hdel) { const avant = [...(S().hist || [])]; Store.set('hist', avant.filter(x => x.id !== t.dataset.hdel)); toast('Sortie supprimée.', () => Store.set('hist', avant)); return; }
    if (t.dataset.htog) { const H = [...(S().hist || [])], e2 = H.find(x => x.id === t.dataset.hid); if (e2?.bilan) { e2.bilan[t.dataset.htog] = !e2.bilan[t.dataset.htog]; Store.set('hist', H); } return; }
    if (t.dataset.hinfo != null) { $('histinfo').hidden = !$('histinfo').hidden; return; }
    if (t.id === 'htout') { histTout = !histTout; renderHist(); return; }
    if (t.dataset.pok != null || t.dataset.pno != null) { const P = propositions()[+(t.dataset.pok ?? t.dataset.pno)]; if (!P) return; Store.set('propVu', { ...(S().propVu || {}), [P.cle]: 1 }); if (t.dataset.pok != null) { Store.set('profil', { ...S().profil, ...P.f() }); toast('Profil ajusté.'); } }
  });
}
function resumeSortie(k) {
  const n = v => fr(+v || 0, 0);
  switch (k) {
    case 'parcours': { const km = +$('km').value, d = +$('dplus').value, act = $('s_terrain').selectedOptions[0]?.textContent || '';
      return [[act, +$('v').value ? fr(+$('v').value) + ' km/h sur le plat' : '', sortie.gpx?.pts?.length ? 'trace GPX' : ''].filter(Boolean).join(' · '), !(km > 0)]; } // 3.84 : km et D+ sont dans le résumé
    case 'quand': { const dt = $('sdate').value;
      return [[dt ? new Date(dt + 'T12:00').toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }) : '', $('cafdep').value.replace(':', ' h '), $('temp').value !== '' ? n($('temp').value) + ' °C' + ($('tmin').value !== '' ? ` (${n($('tmin').value)} au plus froid)` : '') : ''].filter(Boolean).join(' · '), !dt || $('temp').value === '']; }
    case 'sac': { const c = [...$('pris').querySelectorAll('input:checked')].map(i => i.nextElementSibling?.textContent.replace(/ \d[\d\s]* ml$/, '').trim());
      return [[c.join(', ') || 'Aucun contenant', $('cafon').checked ? 'caféine' : ''].filter(Boolean).join(' · '), !c.length]; }
    case 'hist': { const n = (S().hist || []).length, att = bilanAttendu(); return [att ? 'Bilan à faire' : !(S().hist || []).some(e => e.src === 'gpx') ? 'Ajoute tes sorties passées' : `${n} sortie${n > 1 ? 's' : ''}`, !!att]; }
  }
  return ['', false];
}
function renderStuiles() {
  SSEC.forEach(s => { const [r, vide] = resumeSortie(s.k); s.c.classList.toggle('vide', vide); s.c.querySelector('summary span').textContent = vide ? ({ parcours: 'Indique la distance', quand: 'Indique la date et la température', sac: 'Choisis tes contenants', hist: 'Bilan à faire' }[s.k] || 'À remplir') : r; });
}
function ouvrirSec() { renderPtuiles(); }
function resumeSec(k) {
  const p = { ...PROFIL_DEFAUT, ...S().profil }, vs = S().velos || [], v = vs.find(x => x.id === S().veloActif);
  switch (k) {
    case 'ent': { const kmA = +S().velo?.km || 0, ents = entretiensVelo(), n = SUIVIS.filter(t => resteEnt(t, ents.filter(x => x.type === t).sort((x, y) => y.date.localeCompare(x.date))[0], kmA).alerte).length;
      return [n ? `${n} à refaire` : kmA ? `${fr(kmA, 0)} km` : 'Compteur à remplir', n > 0]; }
    case 'notes': { const n = Object.keys(S().notes || {}).length; return [n ? `${n} note${n > 1 ? 's' : ''}` : 'Aucune', false]; }
    case 'moi': return [[(p.prenom || '').trim(), +p.pcy ? fr(p.pcy) + ' kg' : ''].filter(Boolean).join(' · '), !(+p.pcy > 0)];
    case 'sud': { const b = besoinsT(15), n = sudT().filter(x => x.m || x.mn).length; return [`${b.mlH} ml/h · ${b.naH} mg/h à 15 °C${n ? ` · ${n} mesure${n > 1 ? 's' : ''}` : ''}`, false]; }
    case 'energ': return [`${fr(p.glu, 0)} g/h · portions de ${fr(p.gp, 0)} g`, false];
    case 'caf': return [`${(CAF_TYPES.find(c => c[0] === p.caftype)?.[1] || p.cafnom || 'Produit').replace(/ \d+ mg$/, '')} · ${fr(p.cafmg, 0)} mg`, false];
    case 'velos': return [`${vs.length > 1 ? vs.length + ' vélos · ' : ''}${v ? nomVelo(v) : ''}${+p.pneu ? ` · pneus ${fr(p.pneu, 0)} mm` : ''}`, !(+p.pneu > 0)];
    case 'shoes': { const n = (S().chaussures || []).length; return [n ? `${n} paire${n > 1 ? 's' : ''}` : 'Aucune paire', false]; }
    case 'cont': return S().profil?.ctVerif ? ['À vérifier : 2 bidons de 750 ml', true] : [`${fr(Moteur.capacite(contenants()), 1)} L au total`, false];
    case 'temps': { const b = (veloCourant()?.refs || []).find(estBase); return [`${b ? fr(b.v) + ' km/h sur 5 h · ' : ''}${fr(p.mind, 0)} min / 100 m de montée`, false]; }
    case 'lum': { const L = [['lum_av', 'avant'], ['lum_ar', 'arrière'], ['lum_fr', 'frontale']].filter(([x]) => +p[x] > 0); return [L.length ? L.map(([x, n]) => `${n} ${fr(p[x])} h`).join(' · ') : '', !L.length]; }
    case 'save': { const m = sauvMeta(); return [m.last ? `Faite le ${jourFr(m.last)}` : 'Jamais faite', sauvDue()]; }
  }
  return ['', false];
}
function renderPtuiles() {
  (PSEC || []).forEach(p => { if (!p.d) return; if (p.k === 'caf') p.d.hidden = !$('cafon').checked; /* 3.88 : caféine seulement si demandée dans Ma sortie */ const [r, vide] = resumeSec(p.k); p.d.classList.toggle('vide', vide); p.d.querySelector('summary span').textContent = vide ? (p.k === 'cont' ? 'À vérifier' : p.k === 'ent' ? r : p.k === 'save' ? 'À faire' : 'À remplir') : r; });
}
// Molette sur un champ numérique : on sort du champ plutôt que de changer la valeur par erreur
addEventListener('wheel', e => { const a = document.activeElement; if (a?.type === 'number' && e.target === a) a.blur(); }, { passive: true });
function syncSeg() { document.querySelectorAll('.segc').forEach(g => { const sel = g.previousElementSibling; if (sel?.tagName !== 'SELECT') return; g.querySelectorAll('button').forEach(b => { b.setAttribute('aria-pressed', b.dataset.v === sel.value); b.disabled = sel.disabled; }); }); }
function renderAll() { if (migrerGarage() || migrerSud()) return; renderGarage(); renderShoes(); renderSud(); renderNav(); calc(); renderContenants(); renderChecklist(); renderNotes(); renderRefs(); renderHist(); renderVelo(); renderProfil(); syncSeg(); renderPtuiles(); if ($('v-' + vueCourante()).hidden) route(); else if (vueCourante() === 'accueil') renderAccueil(); }
Store.sub(renderAll);
renderAll(); route(); finRestaurer();

/* ---------- Hors ligne ---------- */
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) navigator.serviceWorker.register('sw.js').catch(() => {});
}
