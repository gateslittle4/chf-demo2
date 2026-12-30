// components/ArchivesPanel.js
const React = window.React;
const { useState, useEffect, useMemo } = React;
const { CATEGORIES_LISTE, CONFIG_LITS } = require('../utils/constants');
const { echapperHTML, formaterNomPropre, formatPrix, formatPrixEtGdes, formatGourdes } = require('../utils/helpers');
const { Eye, Pencil, Trash2, Printer, Clock, FolderOpen, X, Download, Check } = require('../utils/icons');
const { chf, toEpisodeApi } = require('../api/supabase');
const { LOGO_CHF_BASE64 } = require('../utils/logoChf');
const { resumeSejourFiches } = require('../utils/sejour');
const { enregistrerAudit } = require('../api/firebase');
const NOM_COMPLET_ONG = { "MSF-H": "MSF-HOLLANDE", "MSF-F": "MSF-FRANCE" }; // affiché en entier dans les rapports Excel — complète ici si d'autres partenaires sont abrégés

// ExcelJS (~1 Mo) n'est chargé qu'au moment où on génère vraiment un fichier Excel de lot -- pas à
// chaque ouverture de l'app, qui n'en a besoin que rarement. Mémorisé : un seul <script> injecté
// même si on génère plusieurs lots dans la même session.
let promesseExcelJS = null;
function chargerExcelJS() {
  if (window.ExcelJS) return Promise.resolve();
  if (promesseExcelJS) return promesseExcelJS;
  promesseExcelJS = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/exceljs@4.4.0/dist/exceljs.min.js';
    script.onload = () => resolve();
    script.onerror = () => { promesseExcelJS = null; reject(new Error("Impossible de charger le générateur Excel — vérifie ta connexion.")); };
    document.head.appendChild(script);
  });
  return promesseExcelJS;
}
// Partenaires dont l'en-tête Excel porte la consigne de virement (compte du CHF) et le quadrillage
// complet, comme le modèle envoyé à ALIMA. Ajouter ici un autre partenaire au besoin.
const VIREMENT_PAR_ONG = {
  'ALIMA': { consigne: "Faites le Virement au Numero de compte suivant:", compte: "BNC-3360-001390", titulaire: "Centre Hospitalier de Fontaine" },
  'Capital Bank': { consigne: "Faites le Virement au Numero de compte suivant:", compte: "BNC-3360-001390", titulaire: "Centre Hospitalier de Fontaine" }
};
const nomCompletOng = (nom) => NOM_COMPLET_ONG[nom] || nom;
// Rabais fixé par contrat pour certains partenaires -- toujours appliqué, jamais une case à cocher
// à retenir (contrairement au rabais ponctuel proposé aux autres ONG). Ajouter ici si un autre
// partenaire a lui aussi un pourcentage fixe écrit dans son contrat.
const RABAIS_CONTRACTUEL_PAR_ONG = { "MSF-F": 10 };
// "2026-08" -> "Août 2026", pour afficher le mois assigné à un lot
const formaterMoisFr = (moisLot) => {
  if (!moisLot) return '';
  const [annee, mois] = moisLot.split('-');
  const nom = new Date(Number(annee), Number(mois) - 1, 1).toLocaleString('fr-FR', { month: 'long' });
  return `${nom.charAt(0).toUpperCase()}${nom.slice(1)} ${annee}`;
};

// Détermine le mois à mettre sur un lot : celui où sont datées le plus de transactions (dossiers,
// via leur date d'entrée) parmi les dossiers de ce lot -- pas un choix arbitraire.
const moisMajoritaireDossiers = (dossiers) => {
  const compteParMois = {};
  (dossiers || []).forEach(d => {
    const date = d.dateEntreePourTri;
    if (!date || date === '9999-12-31') return;
    const mois = date.slice(0, 7);
    compteParMois[mois] = (compteParMois[mois] || 0) + 1;
  });
  const moisTries = Object.entries(compteParMois).sort((a, b) => b[1] - a[1]);
  return moisTries.length > 0 ? moisTries[0][0] : null;
};

// Cumule le breakdown de toutes les fiches d'un dossier, toutes catégories confondues (clés brutes)
const cumulCategoriesDossier = (v) => {
  const totaux = {};
  (v.fiches || []).forEach(f => { Object.entries(f.breakdown || {}).forEach(([cle, montant]) => { totaux[cle] = (totaux[cle] || 0) + (montant || 0); }); });
  return totaux;
};

// Medicaments de sortie : un dossier qui a un sejour (exeat) devrait avoir au moins 2 medicaments
// "de sortie" (Ferfolat, Globugen, Tothema, Amox..., Vit C, Paracetamol) dans la fiche du sejour
// elle-meme, ou dans une fiche jusqu'a 3 numeros avant/apres (par numero de fiche) -- sinon ils ont
// probablement ete oublies. Comparaison insensible aux accents/majuscules.
const MEDICAMENTS_SORTIE_MOTSCLES = ['ferfolat', 'globugen', 'tothema', 'amox', 'paracetamol', 'vitamine c', 'vit c'];
const MARGE_FICHES_AUTOUR_EXEAT = 3;
const normaliserTexte = (t) => (t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();
const estMedicamentSortie = (nomLigne) => { const n = normaliserTexte(nomLigne); return MEDICAMENTS_SORTIE_MOTSCLES.some(mc => n.includes(mc)); };

// Oxytocine (Syntocinon...) est typiquement administrée pour déclencher/accélérer un accouchement --
// si elle est facturée mais qu'aucun accouchement ni césarienne n'apparaît sur le dossier, l'acte a
// probablement été oublié dans la fiche : signale pour aller vérifier le dossier.
const estOxytocine = (nomLigne) => normaliserTexte(nomLigne).includes('oxytocin');
// Un patient opéré (catégorie Chirurgie) doit aussi avoir une "Consultation Chirurgie" facturée : sans elle, la
// consultation a probablement été oubliée -- rappel affiché dans la liste du lot (pas dans l'export Excel).
const dossierAConsultationChirurgie = (dossier) => (dossier.fiches || []).some(f => (f.rawState?.lignesCalcul || []).some(l => l.itemId === 'a23' || normaliserTexte(l.nom).includes('consultation chirurgie')));
const dossierAOxytocine = (dossier) => (dossier.fiches || []).some(f => (f.rawState?.lignesCalcul || []).some(l => l.type === 'med' && estOxytocine(l.nom)));

// Distance de Levenshtein (nombre minimal de lettres à ajouter/retirer/changer pour passer de a à b)
// -- utilisée pour la recherche approximative de patient dans un lot (tolère une faute de frappe).
const distanceLevenshtein = (a, b) => {
  const m = a.length, n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] : 1 + Math.min(dp[i - 1][j - 1], dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return dp[m][n];
};
// Recherche de patient dans un lot : match direct (sous-chaîne, insensible accents/casse) en
// priorité, sinon tolère une orthographe approchée (faute de frappe, lettre en trop/en moins) --
// comparé à la fois au nom complet et à chaque "mot" du nom, avec une marge d'erreur proportionnelle
// à la longueur de la recherche.
const nomCorrespondApproximativement = (nomDossier, recherche) => {
  const cible = normaliserTexte(recherche);
  if (!cible) return true;
  const nom = normaliserTexte(nomDossier);
  if (nom.includes(cible)) return true;
  const seuil = Math.max(1, Math.floor(cible.length * 0.3));
  if (distanceLevenshtein(nom, cible) <= seuil) return true;
  return nom.split(' ').some(mot => distanceLevenshtein(mot, cible) <= seuil);
};
const compterMedicamentsSortie = (fiche) => (fiche?.rawState?.lignesCalcul || []).filter(l => l.type === 'med' && estMedicamentSortie(l.nom)).length;
const medicamentsSortieManquants = (dossier) => {
  const fiches = [...(dossier.fiches || [])].sort((a, b) => (a.numeroFiche || 0) - (b.numeroFiche || 0));
  const indexesSejour = fiches.map((f, i) => (f.exeat ? i : -1)).filter(i => i !== -1);
  if (indexesSejour.length === 0) return false; // pas de sejour dans ce dossier -> alerte non applicable
  return !indexesSejour.some(i => {
    const debut = Math.max(0, i - MARGE_FICHES_AUTOUR_EXEAT), fin = Math.min(fiches.length - 1, i + MARGE_FICHES_AUTOUR_EXEAT);
    for (let j = debut; j <= fin; j++) { if (compterMedicamentsSortie(fiches[j]) >= 2) return true; }
    return false;
  });
};

// Regroupement mere/bebe (utilise pour la liste d'un lot a l'ecran ET l'export Excel) : un dossier
// nomme "Bb <nom de la mere>" (ou "Bebe <nom>") est trie juste apres le dossier de sa mere, meme
// si sa propre date d'entree differe -- il herite de la date de la mere pour le tri. La recherche
// de la mere se fait dans TOUT l'archive (tousLesDossiers), pas seulement dans le lot en cours --
// la mere peut avoir ete facturee dans un autre lot ou un autre mois. Le rapprochement mere/bebe
// compare les noms normalises (normaliserTexte : insensible aux accents/majuscules/espaces), pour
// ne pas rater un lien a cause d'une orthographe legerement differente entre les deux dossiers.
// Calcule aussi 7 alertes de controle qualite par dossier (affichees a l'ecran seulement, jamais
// dans l'export Excel envoye aux partenaires, qui reste tel que tape) :
//  - estBebeSansMere : bebe dont la mere n'est trouvee nulle part dans l'archive (fiche d'urgence a envisager)
//  - orthographeIncoherente : mere trouvee, mais le nom tape dans "Bb <nom>" differe (accents/espaces)
//    du nom exact du dossier de la mere -- a harmoniser avant l'envoi du lot
//  - cesarienneSansSono : dossier avec cesarienne/accouchement mais aucune sonographie facturee
//  - sansExeat : dossier sans aucun sejour/exeat NI hebergement facture -- un hebergement facture
//    (cumul.hospit > 0) est en soi la preuve d'un sejour, meme si l'objet exeat n'a pas ete
//    enregistre sur la fiche (vieilles donnees, saisie manuelle) : pas la peine de re-notifier
//  - sansAdmission : dossier sans "Admission / Consultation" (urgence, pediatre...), sauf les bebes
//    dont la mere est trouvee (ils sont rattaches a l'admission de leur mere)
//  - medicamentsSortieManquants : sejour sans medicaments de sortie dans la fiche ou les 3 fiches
//    avant/apres
//  - oxytocineSansAccouchement : oxytocine facturee mais aucun accouchement/cesarienne sur le dossier
// \d* après bb/bébé : reconnaît aussi "Bb1"/"Bb2" (jumeaux) -- sans ça ces dossiers n'étaient jamais
// traités comme des bébés du tout (ni rapprochement avec la mère, ni tri par sa date de séjour).
const extraireNomMerePortion = (nom) => { const m = (nom || '').trim().match(/^(?:bb\d*|beb[ée]\d*)\.?\s+(.+)$/i); return m ? m[1].trim() : null; };
const estUnBebe = (nom) => extraireNomMerePortion(nom) !== null;
const cleFamilleDossier = (nom) => normaliserTexte(extraireNomMerePortion(nom) || nom);
// Clé insensible à l'ordre des mots (ex. "Jean Pierre" / "Pierre Jean" donnent la même clé) --
// certaines fiches inversent prénom/nom entre le dossier du bébé et celui de la mère.
const cleMotsTries = (cleNormalisee) => cleNormalisee.split(' ').filter(Boolean).sort().join(' ');
// Nombre de fautes de frappe tolérées selon la longueur du nom (distanceLevenshtein, définie plus
// haut pour la recherche de patient) -- volontairement strict (1 pour un nom court, 2 au-delà de
// 20 caractères) pour ne jamais rapprocher deux patientes différentes dans le rapprochement mère/bébé.
const seuilFauteFrappe = (cle) => cle.length > 20 ? 2 : 1;

// Construit l'index des dossiers "mère" (tout ce qui n'est pas un bébé) du pool de recherche, pour
// résoudre ensuite la clé de chaque bébé en 3 passes, de la plus sûre à la plus tolérante :
//  1. clé normalisée identique (accents/casse/espaces ignorés, comme avant)
//  2. mêmes mots mais dans un ordre différent -- seulement si un SEUL dossier mère correspond à cet
//     ensemble de mots (sinon ambigu, on ne devine pas)
//  3. à une faute de frappe près (seuilFauteFrappe) -- seulement si un SEUL dossier mère du pool est
//     à cette distance (sinon ambigu, on ne devine pas)
// Un résultat ambigu ou introuvable laisse le bébé "sans mère" plutôt que de risquer un mauvais
// rapprochement entre deux patientes différentes.
const construireIndexMeres = (poolRecherche) => {
  const parCle = {}; // cle exacte -> liste des dossiers mères portant ce nom (plusieurs séjours possibles)
  const parCleTriee = {}; // clé mots-triés -> liste des dossiers mères partageant ces mots
  poolRecherche.forEach(v => {
    if (estUnBebe(v.nomPatient)) return;
    const cle = cleFamilleDossier(v.nomPatient);
    (parCle[cle] = parCle[cle] || []).push(v);
    const cleTriee = cleMotsTries(cle);
    (parCleTriee[cleTriee] = parCleTriee[cleTriee] || []).push(v);
  });
  const toutesLesCles = Object.keys(parCle);
  const jours = (d) => { const t = d && d !== '9999-12-31' ? Date.parse(d) : NaN; return Number.isFinite(t) ? t / 86400000 : null; };
  const ecartJours = (m, bebe) => { const x = jours(m.dateEntreePourTri), y = jours(bebe && bebe.dateEntreePourTri); return x == null || y == null ? Infinity : Math.abs(x - y); };
  // Plusieurs dossiers mère peuvent porter le même nom (ex. deux séjours à des mois différents, ou chez
  // deux partenaires) : on garde celui du même partenaire que le bébé, puis le plus proche en date.
  const choisir = (liste, bebe) => {
    if (liste.length <= 1) return liste[0] || null;
    const memePartenaire = liste.filter(m => bebe && m.ongPartenaire === bebe.ongPartenaire);
    return (memePartenaire.length ? memePartenaire : liste).reduce((meilleur, m) => ecartJours(m, bebe) < ecartJours(meilleur, bebe) ? m : meilleur);
  };
  const resoudreFlou = (cleBebe, bebe) => {
    const candidatsOrdre = (parCleTriee[cleMotsTries(cleBebe)] || []).filter(m => cleFamilleDossier(m.nomPatient) !== cleBebe);
    if (candidatsOrdre.length === 1) return candidatsOrdre[0];
    const seuil = seuilFauteFrappe(cleBebe);
    const candidatsProches = toutesLesCles.filter(c => c !== cleBebe && distanceLevenshtein(c, cleBebe) <= seuil).flatMap(c => parCle[c]);
    if (candidatsProches.length === 1) return candidatsProches[0];
    return null;
  };
  const resoudre = (cleBebe, bebe) => {
    const exact = choisir(parCle[cleBebe] || [], bebe);
    const flou = resoudreFlou(cleBebe, bebe);
    // Exemple réel : "Bb1 Chery Roseberline" (MSF-H, août) correspondait exactement à une AUTRE patiente
    // "Chery Roseberline" (ALIMA, octobre) et se faisait ranger loin de sa vraie mère "Chery Rose Berline"
    // (MSF-H, août, une faute d'espace près). Un nom quasi identique du MÊME partenaire et nettement plus
    // proche en date l'emporte donc sur un nom exact d'un autre partenaire.
    if (exact && flou && bebe && flou.ongPartenaire === bebe.ongPartenaire && exact.ongPartenaire !== bebe.ongPartenaire && ecartJours(flou, bebe) < ecartJours(exact, bebe)) return flou;
    return exact || flou;
  };
  return { resoudre };
};

// Doublons probables : la même personne enregistrée en deux dossiers séparés (ex. un dossier labo et
// un dossier sono, tapés avec un nom à une lettre près). On regarde, pour chaque dossier SANS LOT, les
// autres dossiers SANS LOT du même partenaire dont le nom est proche :
//  - mêmes mots dans n'importe quel ordre, à 1 lettre près (noms de 6+ lettres) ou 2 lettres près (10+) ;
//  - ou, le même jour d'entrée, au moins 2 mots du nom en commun (ex. "Rene Marie Carmel" / "Rene Marie Canose").
// Les bébés ne sont comparés qu'entre noms identiques : Bb1/Bb2 sont des jumeaux, pas des doublons.
// Partenaires pour lesquels on cherche les doublons (un même patient enregistré en 2 dossiers, ex. labo
// d'un côté et sono de l'autre) -- AVSI saisit ses examens séparément. Ajouter un partenaire ici suffit.
const ONG_AVEC_DETECTION_DOUBLONS = ['AVSI'];
// Plancher du numéro de lot (= numéro de facture) par partenaire : le prochain lot ne portera jamais un numéro
// inférieur. MSF-H : la facture suivante est la n° 18. Une fois le lot 18 généré, le suivant est 19, etc.
const NUMERO_LOT_MINIMUM_PAR_ONG = { 'MSF-H': 18 };
const cleDoublon = (paire) => [paire.a.id, paire.b.id].sort().join('|');
const trouverDoublonsProbables = (dossiersSansLot, tousLesDossiersDuPartenaire) => {
  const cle = (v) => cleMotsTries(normaliserTexte(v.nomPatient));
  const dateValide = (v) => v.dateEntreePourTri && v.dateEntreePourTri !== '9999-12-31' ? v.dateEntreePourTri : null;
  // Distance entre deux noms, mot par mot (chaque mot de l'un est rapproché du mot le plus proche de
  // l'autre, donc l'ordre des mots ne compte pas) -- un tri alphabétique des mots ferait passer
  // "Misere Odeline" / "Misere Adeline" pour très différents ("adeline" avant "misere", "odeline" après).
  const distanceMots = (a, b) => {
    const ma = normaliserTexte(a.nomPatient).split(' ').filter(Boolean), mb = normaliserTexte(b.nomPatient).split(' ').filter(Boolean);
    if (ma.length !== mb.length) return distanceLevenshtein(cle(a), cle(b));
    const libres = [...mb];
    return ma.reduce((somme, m) => {
      let meilleur = 0, d = Infinity;
      libres.forEach((x, i) => { const dd = distanceLevenshtein(m, x); if (dd < d) { d = dd; meilleur = i; } });
      libres.splice(meilleur, 1);
      return somme + d;
    }, 0);
  };
  const proches = (a, b) => {
    const bebeA = estUnBebe(a.nomPatient), bebeB = estUnBebe(b.nomPatient);
    if (bebeA !== bebeB) return false;
    const ka = cle(a), kb = cle(b);
    if (bebeA) return normaliserTexte(a.nomPatient) === normaliserTexte(b.nomPatient);
    const dist = distanceMots(a, b), court = Math.min(ka.length, kb.length);
    if (dist <= 1 && court >= 6) return true;
    if (dist <= 2 && court >= 10) return true;
    const da = dateValide(a), db = dateValide(b);
    if (da && da === db && dist <= 5) {
      const motsB = new Set(ka.split(' ').length ? kb.split(' ') : []);
      return ka.split(' ').filter(m => m.length >= 3 && motsB.has(m)).length >= 2;
    }
    return false;
  };
  const paires = [], dejaVues = new Set();
  dossiersSansLot.forEach(a => {
    tousLesDossiersDuPartenaire.forEach(b => {
      if (a.id === b.id) return;
      // Deux dossiers de lots différents ne sont jamais des doublons (même patient revenu un autre mois) :
      // on ne compare que des dossiers au même état de lot (ici : tous les deux sans lot).
      if ((a.numeroLot ?? null) !== (b.numeroLot ?? null)) return;
      const id = [a.id, b.id].sort().join('|');
      if (dejaVues.has(id)) return;
      if (proches(a, b)) { dejaVues.add(id); paires.push({ a, b }); }
    });
  });
  return paires;
};

// Jumeaux probables : une mère qui a au moins 2 dossiers bébé rattachés (mêmes règles de rapprochement
// que ci-dessus, donc "Bb1 X" / "Bb2 X" / "Bb X" proches du nom de la mère comptent tous). Sert à
// signaler "accouchement gémellaire possible" à côté du nom de la mère dans la liste d'un lot --
// jamais dans l'export Excel. Calculé une fois par pool de dossiers (le tri d'un lot est refait pour
// chaque lot, avec le même pool "toutes les archives").
const bebesParMereCache = new WeakMap();
const bebesRattachesParMere = (poolRecherche, indexMeres) => {
  if (bebesParMereCache.has(poolRecherche)) return bebesParMereCache.get(poolRecherche);
  const parMere = {};
  poolRecherche.forEach(v => {
    if (!estUnBebe(v.nomPatient)) return;
    const mere = indexMeres.resoudre(cleFamilleDossier(v.nomPatient), v);
    if (mere) (parMere[mere.id] = parMere[mere.id] || []).push(v);
  });
  bebesParMereCache.set(poolRecherche, parMere);
  return parMere;
};
// Naissances multiples : 2 = jumeaux, 3 = triplés, 4 = quadruplés, au-delà on donne simplement le nombre.
const libelleNaissanceMultiple = (n) => {
  if (n === 2) return { emoji: '👶👶', mot: 'Jumeaux' };
  if (n === 3) return { emoji: '👶👶👶', mot: 'Triplés' };
  if (n === 4) return { emoji: '👶👶👶👶', mot: 'Quadruplés' };
  return { emoji: '👶', mot: `${n} bébés` };
};
const aAccouchementGemellaire = (dossier) => (dossier.fiches || []).some(f =>
  (f.rawState?.lignesCalcul || []).some(l => l.type === 'acte' && (l.itemId === 'a3' || /g[ée]mellaire/i.test(l.nom || ''))));

const trierAvecRegroupementMereBebe = (dossiersDuLot, tousLesDossiers) => {
  const poolRecherche = tousLesDossiers || dossiersDuLot;
  const indexMeres = construireIndexMeres(poolRecherche);
  const bebesParMere = bebesRattachesParMere(poolRecherche, indexMeres);
  // Résout une fois pour toutes la mère de chaque dossier du lot (mémoïsé par id) -- réutilisé pour
  // le tri chronologique ET pour les indicateurs plus bas, afin de toujours pointer vers la même mère.
  const mereResolueParId = {};
  dossiersDuLot.forEach(v => {
    mereResolueParId[v.id] = estUnBebe(v.nomPatient) ? indexMeres.resoudre(cleFamilleDossier(v.nomPatient), v) : null;
  });
  const idsDuLot = new Set(dossiersDuLot.map(v => v.id));
  const aUneDate = (v) => !!v.dateEntreePourTri && v.dateEntreePourTri !== '9999-12-31';
  // Un bébé hérite de la date de sa mère seulement si elle est dans CE lot (il se range alors juste
  // après elle) ou s'il n'a lui-même aucune date. Sinon sa mère est ailleurs (autre lot/partenaire) :
  // le ranger à la date de sa mère le placerait à un endroit incohérent avec la date qui s'affiche
  // sur sa ligne (ex. Bb1 Almeus Rosemene, 23/08 chez MSF-H, rangé au 09/08 avec la date de sa mère MSF-F).
  const dateEffective = (v) => {
    const mere = mereResolueParId[v.id];
    return mere && (idsDuLot.has(mere.id) || !aUneDate(v)) ? mere.dateEntreePourTri : v.dateEntreePourTri;
  };
  return [...dossiersDuLot].sort((a, b) => {
    const diff = new Date(dateEffective(a)) - new Date(dateEffective(b));
    if (diff !== 0) return diff;
    const cleA = (mereResolueParId[a.id] ? cleFamilleDossier(mereResolueParId[a.id].nomPatient) : cleFamilleDossier(a.nomPatient));
    const cleB = (mereResolueParId[b.id] ? cleFamilleDossier(mereResolueParId[b.id].nomPatient) : cleFamilleDossier(b.nomPatient));
    if (cleA !== cleB) return cleA.localeCompare(cleB);
    const bebeA = estUnBebe(a.nomPatient), bebeB = estUnBebe(b.nomPatient);
    if (bebeA !== bebeB) return bebeA ? 1 : -1;
    // Deux bébés de la même mère (jumeaux) : le plus ancien séjour d'abord, puis Bb1 avant Bb2.
    if (bebeA && bebeB) {
      const ecart = new Date(aUneDate(a) ? a.dateEntreePourTri : '9999-12-31') - new Date(aUneDate(b) ? b.dateEntreePourTri : '9999-12-31');
      if (ecart !== 0) return ecart;
      return a.nomPatient.localeCompare(b.nomPatient, 'fr', { numeric: true });
    }
    return 0;
  }).map(v => {
    const bebe = estUnBebe(v.nomPatient);
    const mere = mereResolueParId[v.id];
    const estBebeAvecMere = bebe && !!mere;
    const cumul = cumulCategoriesDossier(v);
    const nomMereExtrait = bebe ? extraireNomMerePortion(v.nomPatient) : null;
    return {
      ...v,
      estBebeAvecMere,
      nomMereTrouvee: estBebeAvecMere ? mere.nomPatient : null,
      // Où se trouve la mère par rapport à ce lot : même lot / autre lot (déjà passé) / pas encore en lot.
      mereMemeLot: estBebeAvecMere && v.numeroLot != null && mere.numeroLot === v.numeroLot && idsDuLot.has(mere.id), // seulement si le bébé est VRAIMENT dans un lot (pas dans la liste « en attente »)
      mereNumeroLot: estBebeAvecMere ? (mere.numeroLot ?? null) : null,
      mereOngAutre: estBebeAvecMere && mere.ongPartenaire && mere.ongPartenaire !== v.ongPartenaire ? mere.ongPartenaire : null,
      estBebeSansMere: bebe && !estBebeAvecMere,
      orthographeIncoherente: estBebeAvecMere && formaterNomPropre(nomMereExtrait) !== formaterNomPropre(mere.nomPatient),
      cesarienneSansSono: ((cumul.cesarienne || 0) > 0 || (cumul.accouchement || 0) > 0) && !((cumul.sono || 0) > 0),
      sansExeat: !(v.fiches || []).some(f => f.exeat) && !((cumul.hospit || 0) > 0),
      sansAdmission: !estBebeAvecMere && !((cumul.service || 0) > 0),
      medicamentsSortieManquants: medicamentsSortieManquants(v),
      chirurgieSansConsultation: ((cumul.chirurgie || 0) > 0) && !dossierAConsultationChirurgie(v),
      oxytocineSansAccouchement: dossierAOxytocine(v) && !((cumul.accouchement || 0) > 0) && !((cumul.cesarienne || 0) > 0),
      nomsBebesRattaches: bebe ? [] : (bebesParMere[v.id] || []).map(b => b.nomPatient),
      jumeauxProbables: !bebe && (bebesParMere[v.id] || []).length >= 2,
      accouchementGemellaireFacture: !bebe && aAccouchementGemellaire(v),
      cesarienneFacturee: (cumul.cesarienne || 0) > 0
    };
  });
};

// Lignes du formulaire papier CHF (reproduction fidèle de la fiche d'admission physique) — ordre et
// libellés calqués sur le papier. "Certificat" n'a pas d'équivalent dans le catalogue de l'app
// (aucune catégorie ne correspond) : sa case reste donc toujours vide, comme les champs Âge/Sexe/
// Statut Matrimonial de l'en-tête, à remplir à la main.
// Toutes les catégories du catalogue (CATEGORIES_LISTE) ont maintenant leur ligne ici, y compris
// "Délivrance", "Radiographie" et "Visite" qui n'existaient pas ou avaient été oubliées quand ce
// formulaire a été calqué sur le papier original -- sans leur ligne, leur montant tombait hors
// formulaire et déclenchait à tort l'avertissement "catégories non couvertes". Le calcul d'écart
// (ecartCategoriesHorsFormulaire) reste en place comme filet de sécurité pour toute future catégorie
// ajoutée au catalogue sans être ajoutée ici.
const LIGNES_FORMULAIRE_CHF = [
  { key: 'service', label: 'Services' },
  { key: 'visite', label: 'Visite' },
  { key: 'hospit', label: 'Lit Hospit.' },
  { key: 'labo', label: 'Laboratoire' },
  { key: 'radio', label: 'Radiographie' },
  { key: 'med', label: 'Médicaments' },
  { key: 'nebulisation', label: 'Nébulisation' },
  { key: 'oxygene', label: 'Oxygène' },
  { key: 'curetage', label: 'Curetage' },
  { key: 'accouchement', label: 'Accouchement' },
  { key: 'deliverance', label: 'Délivrance' },
  { key: 'suture', label: 'Suture' },
  { key: 'drainage', label: 'Drainage' },
  { key: 'certificat', label: 'Certificat' },
  { key: 'pansement', label: 'Pansement' },
  { key: 'cesarienne', label: 'Césarienne' },
  { key: 'ecg', label: 'ECG' },
  { key: 'pap', label: 'PAP' },
  { key: 'sono', label: 'Sonographie' },
  { key: 'chirurgie', label: 'Chirurgie' },
];
const NB_COLONNES_MONTANT_FORMULAIRE = 8; // largeur du tableau papier reproduite à l'identique

// Cumule le breakdown de toutes les fiches du dossier, par clé de LIGNES_FORMULAIRE_CHF
// (même logique que ventilationDossier, mais gardant les clés à 0 et sans filtrage)
const cumulPourFormulaireCHF = (dossier) => {
  const totaux = {};
  LIGNES_FORMULAIRE_CHF.forEach(l => totaux[l.key] = 0);
  (dossier.fiches || []).forEach(f => {
    Object.entries(f.breakdown || {}).forEach(([cle, montant]) => { if (totaux[cle] !== undefined) totaux[cle] += (montant || 0); });
  });
  return totaux;
};

// Toutes les périodes d'hébergement du dossier (une par fiche ayant une période 1, + une de plus si
// la fiche a une 2e période) — pour gérer le cas d'un patient admis/hospitalisé à plusieurs reprises.
// Si une seule des deux dates (entrée/sortie) est renseignée -- cas fréquent : admission et sortie
// le même jour -- l'autre est traitée comme identique (séjour d'un jour), exactement comme au moment
// de la saisie (voir dateEntree1Eff/dateSortie1Eff dans CalculateurPanel.js). Appliqué aussi ici, à
// la lecture, pour corriger l'affichage des dossiers enregistrés avant ce correctif (23/09-25/09 :
// stockés avec une seule date, sans l'avoir re-remplie depuis) sans avoir à toucher la base.
const periodesSejourDossier = (dossier) => {
  const dates = [];
  (dossier.fiches || []).forEach(f => {
    const e1 = f.rawState?.dateEntree1, s1 = f.rawState?.dateSortie1;
    if (e1 || s1) dates.push({ in: e1 || s1, out: s1 || e1 });
    const e2 = f.rawState?.dateEntree2, s2 = f.rawState?.dateSortie2;
    if (f.rawState?.multiPeriode && (e2 || s2)) dates.push({ in: e2 || s2, out: s2 || e2 });
  });
  return dates;
};

// "Date D'admission" du formulaire : la ou les période(s) d'entrée-sortie du séjour ("du 10/08/2026
// au 15/08/2026", ou "du 10/08/2026 au 16/12/2026 et du 02/01/2027 au 05/01/2027" si plusieurs) ;
// année incluse (sinon impossible de savoir de quelle année il s'agit en relisant le rapport plus
// tard) ; seule la date d'ouverture du dossier sert de repli quand il n'y a aucun séjour du tout
// (ex. simple achat/consultation) -- déjà au format JJ/MM/AAAA (toLocaleDateString fr-FR).
const dateAdmissionFormulaireCHF = (dossier) => {
  const periodes = periodesSejourDossier(dossier);
  if (periodes.length === 0) return dossier.dateHeure || '';
  return periodes.map(d => d.in === d.out
    ? d.in.split('-').reverse().join('/')
    : `du ${d.in.split('-').reverse().join('/')} au ${d.out.split('-').reverse().join('/')}`
  ).join(' et ');
};

// Même texte que dateAdmissionFormulaireCHF mais sans l'année (JJ/MM) -- format utilisé dans la
// colonne "Date" de l'Excel du lot, où l'année est déjà donnée une seule fois en en-tête
// ("DATE D'ADMISSION : OCTOBRE 2026"). Recalculé à chaque génération du fichier à partir des fiches
// elles-mêmes (jamais depuis une valeur figée) : un dossier archivé avec l'ancien code, puis
// réimprimé après ce correctif, affiche la bonne date sans qu'on ait besoin de le retoucher.
const periodeSejourTexteCourt = (dossier) => {
  const periodes = periodesSejourDossier(dossier);
  if (periodes.length === 0) return '';
  return periodes.map(d => d.in === d.out
    ? d.in.split('-').reverse().slice(0, 2).join('/')
    : `du ${d.in.split('-').reverse().slice(0, 2).join('/')} au ${d.out.split('-').reverse().slice(0, 2).join('/')}`
  ).join(' et ');
};

function HistoriqueVerifPanel({ verifications, setVerifications, onChargerPourModif, onSupprimer, filtreInitialNom, clearFiltreInitialNom, userRole, showToast, onChangerTypeOng, listeOng, listeOngDocs, confirmModal, setConfirmModal, lotInitialFocus, clearLotInitialFocus }) {
  const [focusedVerif, setFocusedVerif] = useState(null);
  const [ficheAValider, setFicheAValider] = useState(null); // id du dossier dont on affiche les boutons ✅/✖ pour valider le marquage ⚠️
  const [editTypeArchiveOuvert, setEditTypeArchiveOuvert] = useState(false);
  const [nouveauTypeArchive, setNouveauTypeArchive] = useState("ONG");
  const [nouvelOngArchive, setNouvelOngArchive] = useState("");
  const [filtreOng, setFiltreOng] = useState("");
  const [rechercheNomPatient, setRechercheNomPatient] = useState("");
  const [filtreDateDebut, setFiltreDateDebut] = useState("");
  const [filtreDateFin, setFiltreDateFin] = useState("");
  const [nombreAffiche, setNombreAffiche] = useState(100);
  const [filtreCategorie, setFiltreCategorie] = useState("");
  const [filtreType, setFiltreType] = useState("");
  const [filtreStatut, setFiltreStatut] = useState("");
  const [appliqueRabais10, setAppliqueRabais10] = useState(false);
  const [montantDonIntrants, setMontantDonIntrants] = useState("");
  // Mois facturé par ce lot -- par défaut le mois précédent (comme l'ancien calcul automatique dans
  // l'Excel), mais modifiable : utile pour générer un lot en retard ou pour de la saisie de données
  // passées, où "le mois précédent la date du jour" ne correspondrait pas au bon mois.
  const [moisLotChoisi, setMoisLotChoisi] = useState(() => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; });
  const [sousOngletArchives, setSousOngletArchives] = useState("dossiers");
  const [lotOngSelectionne, setLotOngSelectionne] = useState("");
  const [lotFocusedNumero, setLotFocusedNumero] = useState(null);
  const [dossierAAjouterAuLot, setDossierAAjouterAuLot] = useState("");
  const [rechercheLot, setRechercheLot] = useState("");
  const [filtreCategorieLot, setFiltreCategorieLot] = useState(""); // "", "cesarienne", "accouchement", "chirurgie"

  useEffect(() => { if (filtreInitialNom) { setRechercheNomPatient(filtreInitialNom); clearFiltreInitialNom(); } }, [filtreInitialNom]);
  useEffect(() => {
    if (lotInitialFocus) {
      setSousOngletArchives("lots");
      setLotOngSelectionne(lotInitialFocus.ongPartenaire);
      setLotFocusedNumero(lotInitialFocus.numeroLot);
      clearLotInitialFocus();
    }
  }, [lotInitialFocus]);
  // Rabais 10% pré-coché automatiquement pour les partenaires avec un pourcentage fixé au contrat
  // (RABAIS_CONTRACTUEL_PAR_ONG) -- pas besoin de s'en souvenir à chaque lot.
  useEffect(() => { setAppliqueRabais10(!!RABAIS_CONTRACTUEL_PAR_ONG[lotOngSelectionne]); setMontantDonIntrants(""); setRechercheLot(""); setFiltreCategorieLot(""); }, [lotFocusedNumero, lotOngSelectionne]);
  useEffect(() => { setNombreAffiche(100); }, [filtreType, filtreOng, rechercheNomPatient, filtreDateDebut, filtreDateFin, filtreCategorie, filtreStatut]);

  const numeroDepartConfigure = (ongCible) => {
    const doc = (listeOngDocs || []).find(o => o.nom === ongCible);
    return Math.max(doc?.prochainNumero || 1, NUMERO_LOT_MINIMUM_PAR_ONG[ongCible] || 1);
  };
  // Numéro du prochain lot = le plus grand numéro existant + 1, mais jamais en dessous du "Prochain N°" réglé pour
  // ce partenaire (écran Partenaires) ni du plancher NUMERO_LOT_MINIMUM_PAR_ONG -- avant, ce réglage était ignoré
  // dès qu'un lot existait déjà, donc impossible de caler la numérotation sur celle des factures du partenaire.
  const prochainNumeroLot = (ongCible) => {
    const existants = verifications.filter(v => v.ongPartenaire === ongCible && v.numeroLot != null).map(v => v.numeroLot);
    return Math.max(existants.length > 0 ? Math.max(...existants) + 1 : 1, numeroDepartConfigure(ongCible));
  };

  const ventilationDossier = (v) => {
    const totaux = cumulCategoriesDossier(v);
    const items = CATEGORIES_LISTE.map(cat => ({ key: cat.key, label: cat.label, montant: totaux[cat.key] || 0 })).filter(x => x.montant > 0);
    // Hébergement reste affiché même à 0 Gdes dès qu'il y a un séjour (exeat) sur une fiche du
    // dossier : c'est ce badge qui indique qu'une fiche exeat existe, peu importe le montant facturé
    // (lit gratuit, séjour à 0 jour...) -- sans lui, impossible de repérer d'un coup d'œil dans le
    // lot qu'un séjour a bien été saisi.
    if (!items.some(x => x.key === 'hospit') && (v.fiches || []).some(f => f.exeat)) {
      const catHospit = CATEGORIES_LISTE.find(c => c.key === 'hospit');
      items.push({ key: 'hospit', label: catHospit.label, montant: totaux.hospit || 0 });
    }
    // Hébergement doit toujours apparaître en dernier dans cette liste de badges
    return items.sort((a, b) => (a.key === 'hospit' ? 1 : 0) - (b.key === 'hospit' ? 1 : 0));
  };

  // Type(s) de lit réellement choisi(s) sur les séjours (exeat) du dossier -- affiché à côté du badge
  // Hébergement dans la liste d'un lot, pour repérer d'un coup d'œil si un bébé est resté sur un lit
  // normal plutôt qu'une isolette/incubateur (ou l'inverse). Plusieurs fiches/périodes peuvent avoir
  // des types différents (ex: isolette puis lit normal une fois stabilisé) -- on les liste tous.
  const typesLitDossier = (dossier) => {
    const types = [];
    (dossier.fiches || []).forEach(f => {
      if (!f.exeat) return;
      if (f.exeat.nbJours > 0 && f.exeat.typeLit && !types.includes(f.exeat.typeLit)) types.push(f.exeat.typeLit);
      if (f.exeat.nbJours2 > 0 && f.exeat.typeLit2 && !types.includes(f.exeat.typeLit2)) types.push(f.exeat.typeLit2);
    });
    return types.map(t => CONFIG_LITS[t]?.nom || t).join(' / ');
  };

  const lotsDuPartenaire = useMemo(() => {
    if (!lotOngSelectionne) return [];
    const parNumero = {};
    verifications.forEach(v => {
      if (v.ongPartenaire === lotOngSelectionne && v.numeroLot != null) {
        if (!parNumero[v.numeroLot]) parNumero[v.numeroLot] = [];
        parNumero[v.numeroLot].push(v);
      }
    });
    return Object.keys(parNumero).map(n => Number(n)).sort((a, b) => b - a).map(n => ({
      numero: n,
      dossiers: trierAvecRegroupementMereBebe(parNumero[n], verifications),
      total: parNumero[n].reduce((s, v) => s + (v.totalGlobal || 0), 0),
      moisLot: parNumero[n][0]?.moisLot || null,
      verrouille: !!parNumero[n][0]?.lotVerrouille
    }));
  }, [verifications, lotOngSelectionne]);

  const dossiersEnAttenteDeLot = useMemo(() => {
    if (!lotOngSelectionne) return [];
    return verifications.filter(v => v.ongPartenaire === lotOngSelectionne && (v.status || 'archived') === 'archived' && v.numeroLot == null && !v.verrouilleFacture);
  }, [verifications, lotOngSelectionne]);

  // Paires de dossiers au nom proche (même personne ?) pour les partenaires de ONG_AVEC_DETECTION_DOUBLONS :
  // un dossier sans lot comparé à tous les dossiers du partenaire. Les paires que l'utilisateur a marquées
  // "deux personnes différentes" sont masquées jusqu'au prochain rechargement de la page.
  const [doublonsIgnores, setDoublonsIgnores] = useState([]);
  const [modalDoublonsOuvert, setModalDoublonsOuvert] = useState(false);
  const [fusionEnCours, setFusionEnCours] = useState(false);
  const doublonsProbables = useMemo(() => {
    if (!lotOngSelectionne || !ONG_AVEC_DETECTION_DOUBLONS.includes(lotOngSelectionne)) return [];
    return trouverDoublonsProbables(dossiersEnAttenteDeLot, verifications.filter(v => v.ongPartenaire === lotOngSelectionne))
      .filter(p => !doublonsIgnores.includes(cleDoublon(p)));
  }, [dossiersEnAttenteDeLot, verifications, lotOngSelectionne, doublonsIgnores]);
  const idsDoublonsProbables = useMemo(() => new Set(doublonsProbables.flatMap(p => [p.a.id, p.b.id])), [doublonsProbables]);

  // Le mois du lot suit automatiquement le mois où sont datés le plus de dossiers en attente --
  // pas besoin de le choisir à la main, mais reste modifiable si besoin de corriger.
  useEffect(() => {
    const moisAuto = moisMajoritaireDossiers(dossiersEnAttenteDeLot);
    if (moisAuto) setMoisLotChoisi(moisAuto);
  }, [dossiersEnAttenteDeLot]);

  // Rétro-remplit automatiquement le mois des lots déjà envoyés qui n'en ont pas encore un (générés
  // avant l'ajout de ce champ) : calcule, pour CE lot précisément, le mois où sont datés le plus de
  // ses propres dossiers, et l'applique. Ne touche jamais un lot qui a déjà un mois défini.
  useEffect(() => {
    const lotsSansMois = lotsDuPartenaire.filter(l => !l.moisLot);
    if (lotsSansMois.length === 0) return;
    const moisParId = {};
    lotsSansMois.forEach(lot => {
      const moisCalcule = moisMajoritaireDossiers(lot.dossiers);
      if (moisCalcule) lot.dossiers.forEach(d => { moisParId[d.id] = moisCalcule; });
    });
    const idsARemplir = Object.keys(moisParId);
    if (idsARemplir.length === 0) return;
    setVerifications(prev => prev.map(v => moisParId[v.id] ? { ...v, moisLot: moisParId[v.id] } : v));
    (async () => {
      await Promise.all(idsARemplir.map(async (id) => {
        try { await chf.updateEpisode(id, toEpisodeApi({ moisLot: moisParId[id] })); } catch (e) { /* file d'attente hors-ligne gère le rattrapage */ }
      }));
    })();
  }, [lotsDuPartenaire]);

  // Dossiers déjà envoyés à ce partenaire AVANT la mise en place des lots (verrouillés par l'ancien
  // système, mais sans numéro de lot) — il faut les rattacher rétroactivement à un lot pour que la
  // numérotation soit cohérente avec ce qui a déjà été réellement envoyé.
  const dossiersOrphelinsVerrouilles = useMemo(() => {
    if (!lotOngSelectionne) return [];
    return verifications.filter(v => v.ongPartenaire === lotOngSelectionne && (v.status || 'archived') === 'archived' && v.numeroLot == null && v.verrouilleFacture);
  }, [verifications, lotOngSelectionne]);

  const lotFocused = lotFocusedNumero != null ? (lotsDuPartenaire.find(l => l.numero === lotFocusedNumero) || null) : null;

  // Numéro d'ordre (1, 2, 3...) de chaque dossier dans ce lot -- basé sur l'ordre complet du lot
  // (pas sur la liste filtrée/affichée), donc correspond toujours à la même position que dans
  // l'export Excel envoyé au partenaire. Sert à repérer/nommer un dossier précis (ex. "le 3e du lot").
  const ordinalParDossierLot = useMemo(() => {
    if (!lotFocused) return {};
    const m = {};
    lotFocused.dossiers.forEach((v, i) => { m[v.id] = i + 1; });
    return m;
  }, [lotFocused]);

  // Petit compteur pour vérification avant soumission du lot : combien de dossiers du lot ont une
  // césarienne, un accouchement ou une chirurgie facturée (un même dossier peut compter dans plusieurs cases).
  const compteursLotFocused = useMemo(() => {
    if (!lotFocused) return { cesarienne: 0, accouchement: 0, chirurgie: 0 };
    return lotFocused.dossiers.reduce((acc, v) => {
      const cumul = cumulCategoriesDossier(v);
      if ((cumul.cesarienne || 0) > 0) acc.cesarienne++;
      if ((cumul.accouchement || 0) > 0) acc.accouchement++;
      if ((cumul.chirurgie || 0) > 0) acc.chirurgie++;
      return acc;
    }, { cesarienne: 0, accouchement: 0, chirurgie: 0 });
  }, [lotFocused]);

  // Filtre + recherche appliqués à l'affichage de la liste d'un lot (le lot lui-même, le total, et
  // les impressions/exports groupés restent basés sur TOUS les dossiers du lot, pas seulement ceux
  // affichés ici) : clique sur "Césarienne/Accouchement/Chirurgie" pour voir qui précisément, et/ou
  // tape un nom (recherche approximative, tolère une faute de frappe) pour vérifier s'il est dans ce lot.
  const dossiersLotAffiches = useMemo(() => {
    if (!lotFocused) return [];
    return lotFocused.dossiers.filter(v => {
      if (filtreCategorieLot) {
        const cumul = cumulCategoriesDossier(v);
        if (!((cumul[filtreCategorieLot] || 0) > 0)) return false;
      }
      if (rechercheLot.trim() && !nomCorrespondApproximativement(v.nomPatient, rechercheLot)) return false;
      return true;
    });
  }, [lotFocused, filtreCategorieLot, rechercheLot]);

  const dossiersFiltres = useMemo(() => {
    return verifications.filter(v => {
      const matchType = filtreType === "" || (v.typePatient || 'ONG') === filtreType;
      const matchOng = filtreOng === "" || v.ongPartenaire === filtreOng;
      const matchNom = rechercheNomPatient.trim() === "" || v.nomPatient.toLowerCase().includes(rechercheNomPatient.toLowerCase());
      let matchMois = true;
      if (filtreDateDebut || filtreDateFin) {
        const d = new Date(v.dateEntreePourTri);
        if (isNaN(d)) matchMois = false;
        else {
          if (filtreDateDebut && d < new Date(filtreDateDebut)) matchMois = false;
          if (filtreDateFin) { const fin = new Date(filtreDateFin); fin.setHours(23,59,59,999); if (d > fin) matchMois = false; }
        }
      }
      let matchCategorie = true;
      if (filtreCategorie) { matchCategorie = v.fiches?.some(f => f.breakdown && (f.breakdown[filtreCategorie]||0) > 0) || false; }
      let matchStatut = true;
      if (filtreStatut) { const statut = v.status || 'archived'; matchStatut = statut === filtreStatut; }
      return matchType && matchOng && matchNom && matchMois && matchCategorie && matchStatut;
    });
  }, [verifications, filtreType, filtreOng, rechercheNomPatient, filtreDateDebut, filtreDateFin, filtreCategorie, filtreStatut]);

  // Styles Excel réutilisables (format ExcelJS — remplace xlsx-js-style, qui ne supporte pas les images)
  const EXCEL_STYLES = {
    titre: { font: { bold: true, size: 18 }, alignment: { horizontal: "center", vertical: "center" } },
    sousTitre: { font: { size: 11 }, alignment: { horizontal: "center", vertical: "center" } },
    gras: { font: { bold: true } },
    teteColonne: {
      font: { bold: true }, alignment: { horizontal: "center", vertical: "center" },
      border: { top: { style: "thin" }, bottom: { style: "thin" }, left: { style: "thin" }, right: { style: "thin" } }
    },
    celluleStandard: { border: { top: { style: "thin" }, bottom: { style: "thin" }, left: { style: "thin" }, right: { style: "thin" } } },
    celluleNombre: { alignment: { horizontal: "right" }, numFmt: "#,##0", border: { top: { style: "thin" }, bottom: { style: "thin" }, left: { style: "thin" }, right: { style: "thin" } } },
    celluleTotal: { font: { bold: true }, alignment: { horizontal: "right" }, numFmt: "\"HTG \"#,##0", border: { top: { style: "thin" }, bottom: { style: "thin" }, left: { style: "thin" }, right: { style: "thin" } } },
    grandTotalHtg: { font: { bold: true }, alignment: { horizontal: "right" }, numFmt: "\"HTG \"#,##0", border: { top: { style: "medium" }, bottom: { style: "thin" }, left: { style: "thin" }, right: { style: "thin" } } },
    grandTotalNombre: { font: { bold: true }, alignment: { horizontal: "right" }, numFmt: "#,##0", border: { top: { style: "medium" }, bottom: { style: "thin" }, left: { style: "thin" }, right: { style: "thin" } } },
    celluleFinaleGras: { font: { bold: true, size: 11 }, fill: { type: "pattern", pattern: "solid", fgColor: { argb: "FFD0D0D0" } }, alignment: { horizontal: "right" }, numFmt: "\"HTG \"#,##0", border: { top: { style: "medium" }, bottom: { style: "double" }, left: { style: "thin" }, right: { style: "thin" } } }
  };

  // Applique un style nommé (EXCEL_STYLES.xxx) à une cellule ExcelJS
  const appliquerStyle = (cell, style) => {
    if (!style) return;
    if (style.font) cell.font = style.font;
    if (style.alignment) cell.alignment = style.alignment;
    if (style.border) cell.border = style.border;
    if (style.numFmt) cell.numFmt = style.numFmt;
    if (style.fill) cell.fill = style.fill;
  };

  // Libellés d'export courts, alignés sur le modèle Excel réel du CHF (pas les labels internes de l'app)
  // Chaque catégorie de CATEGORIES_LISTE a sa propre colonne — aucune n'est regroupée dans un fourre-tout "Autres".
  const LABELS_EXPORT = {
    service: 'Admission', hospit: 'Lit/ Hosp', labo: 'Laboratoire', med: 'Medicaments',
    ecg: 'ECG', oxygene: 'O2', cesarienne: 'Cesarienne/Laparo', curetage: 'curtage',
    chirurgie: 'Chirugie', accouchement: 'Accouch', deliverance: 'Delivrance', sono: 'SONO', pansement: 'Pansement',
    suture: 'Suture', drainage: 'Drainage', pap: 'PAP Test', visite: 'Visite',
    nebulisation: 'Nebulisation', radio: 'Radiographie'
  };

  const genererFichierExcelPourLot = async (ongCible, idsDossiers, numeroLot, moisLot) => {
    try {
      await chargerExcelJS();
      // Regroupement mère/bébé : un dossier nommé "Bb <nom de la mère>" est trié juste après le
      // dossier de sa mère (même date effective, ordre alphabétique de la "famille" sinon), même si
      // le bébé n'a pas sa propre date d'hébergement (il hérite alors de celle de sa mère pour le tri).
      // L'alerte "bébé sans mère" reste uniquement dans l'app (toast) — jamais dans le fichier envoyé
      // au partenaire.
      let listeDossiersONG = trierAvecRegroupementMereBebe(verifications.filter(v => idsDossiers.includes(v.id)), verifications);

      if (listeDossiersONG.length === 0) { showToast(`Aucun dossier trouvé pour ${ongCible}`, "error"); return; }
      const nomsBebesSansMere = listeDossiersONG.filter(v => v.estBebeSansMere).map(v => v.nomPatient);
      if (nomsBebesSansMere.length > 0) {
        showToast(`⚠️ Bébé(s) sans dossier de mère dans ce lot (vérifie s'il faut une fiche d'urgence) : ${nomsBebesSansMere.join(', ')}`, "info");
      }

      // Étape B : détection dynamique des colonnes réellement utilisées (rien d'inventé, rien d'oublié)
      const clesVues = new Set(['service', 'hospit', 'labo', 'med']);
      let grandTotalGeneral = 0;
      listeDossiersONG.forEach(doc => {
        (doc.fiches || []).forEach(f => {
          Object.entries(f.breakdown || {}).forEach(([k, val]) => {
            if (!val) return;
            if (LABELS_EXPORT[k]) clesVues.add(k);
          });
          grandTotalGeneral += f.totalGlobal || 0;
        });
      });
      const colonnesExport = Object.keys(LABELS_EXPORT).filter(k => clesVues.has(k)).map(k => ({ key: k, label: LABELS_EXPORT[k] }));

      // Étape C : classeur ExcelJS + en-tête du document
      // Le logo flotte au-dessus de l'en-tête (coin haut-gauche), sans réserver de colonne dédiée dans le tableau.
      const wb = new window.ExcelJS.Workbook();
      // Papier Legal (8,5 x 14 pouces = format n°5 d'Excel) en paysage ; ajusté à une page de large, autant
      // de pages en hauteur que nécessaire, pour que les colonnes ne débordent pas sur une 2e feuille.
      const ws = wb.addWorksheet("Facturation", { pageSetup: { paperSize: 5, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
      const virement = VIREMENT_PAR_ONG[ongCible];
      // La ligne de virement occupe au moins 7 colonnes : un petit lot est complété avec des catégories vides.
      if (virement) Object.keys(LABELS_EXPORT).filter(k => !clesVues.has(k)).slice(0, Math.max(0, 4 - colonnesExport.length)).forEach(k => colonnesExport.push({ key: k, label: LABELS_EXPORT[k] }));
      const derniereCol = colonnesExport.length + 3; // Nom(1) + Date(2) + colonnesExport(n) + Total

      let r = 1;
      const ligneCentree = (texte, style) => {
        ws.mergeCells(r, 1, r, derniereCol);
        const cell = ws.getCell(r, 1);
        cell.value = texte;
        appliquerStyle(cell, style);
        r++;
      };
      ligneCentree("CENTRE HOSPITALIER DE FONTAINE", EXCEL_STYLES.titre);
      ligneCentree("#13, Fontaine Duvivier, Cite Soleil", EXCEL_STYLES.sousTitre);
      ligneCentree("tel: (509) 3647-0563 / 2226-8900", EXCEL_STYLES.sousTitre);
      ligneCentree("centrehfontaine@gmail.com", EXCEL_STYLES.sousTitre);
      r++; // ligne vide

      // Mois assigné à ce lot au moment de sa génération (choisi par la personne, stocké sur les
      // dossiers) ; à défaut (réimpression d'un ancien lot généré avant l'ajout de ce champ), retombe
      // sur l'ancien calcul automatique ("mois précédent la date du jour").
      const moisLotFinal = moisLot || listeDossiersONG[0]?.moisLot || null;
      let moisTexte, anneeTexte;
      if (moisLotFinal) {
        const [annee, mois] = moisLotFinal.split('-');
        moisTexte = new Date(Number(annee), Number(mois) - 1, 1).toLocaleString('fr-FR', { month: 'long' }).toUpperCase();
        anneeTexte = annee;
      } else {
        const moisRapport = new Date(); moisRapport.setDate(1); moisRapport.setMonth(moisRapport.getMonth() - 1);
        moisTexte = moisRapport.toLocaleString('fr-FR', { month: 'long' }).toUpperCase();
        anneeTexte = moisRapport.getFullYear();
      }
      appliquerStyle(ws.getCell(r, 1), EXCEL_STYLES.gras);
      ws.getCell(r, 1).value = "DATE D'ADMISSION :";
      ws.getCell(r, 2).value = `${moisTexte} ${anneeTexte}`;
      r++;
      appliquerStyle(ws.getCell(r, 1), EXCEL_STYLES.gras);
      ws.getCell(r, 1).value = "FACTURE";
      ws.getCell(r, 2).value = `N°${numeroLot}`;
      const colNomOng = virement ? 4 : 5;
      ws.getCell(r, colNomOng).value = nomCompletOng(ongCible);
      appliquerStyle(ws.getCell(r, colNomOng), EXCEL_STYLES.gras);
      r++;
      if (virement) {
        // Placé depuis la droite (le nombre de colonnes varie d'un lot à l'autre) : titulaire sur les
        // 3 dernières colonnes, numéro de compte sur les 2 précédentes (au moins 7 colonnes, garanti plus haut).
        const colTitulaire = derniereCol - 2, colCompte = derniereCol - 4;
        ws.mergeCells(r, 1, r, 2);
        ws.getCell(r, 1).value = virement.consigne;
        ws.mergeCells(r, colCompte, r, colCompte + 1);
        ws.getCell(r, colCompte).value = virement.compte;
        appliquerStyle(ws.getCell(r, colCompte), EXCEL_STYLES.gras);
        ws.mergeCells(r, colTitulaire, r, derniereCol);
        ws.getCell(r, colTitulaire).value = virement.titulaire;
        appliquerStyle(ws.getCell(r, colTitulaire), { font: { bold: true }, alignment: { horizontal: "center", vertical: "center" } });
        for (let ligne = 1; ligne <= r; ligne++) {
          for (let col = 1; col <= derniereCol; col++) ws.getCell(ligne, col).border = EXCEL_STYLES.celluleStandard.border;
        }
        r++;
      }
      r++; // ligne vide

      appliquerStyle(ws.getCell(r, 1), EXCEL_STYLES.teteColonne); ws.getCell(r, 1).value = "Nom et Prenom";
      appliquerStyle(ws.getCell(r, 2), EXCEL_STYLES.teteColonne); ws.getCell(r, 2).value = "Date";
      colonnesExport.forEach((c, i) => { const cell = ws.getCell(r, 3 + i); cell.value = c.label; appliquerStyle(cell, EXCEL_STYLES.teteColonne); });
      { const cell = ws.getCell(r, 3 + colonnesExport.length); cell.value = "Total"; appliquerStyle(cell, EXCEL_STYLES.teteColonne); }
      r++;

      // Étape D : une ligne par dossier
      const totalsParColonne = {};
      colonnesExport.forEach(c => totalsParColonne[c.key] = 0);

      listeDossiersONG.forEach(doc => {
        const totalsPatient = {};
        colonnesExport.forEach(c => totalsPatient[c.key] = 0);
        let totalPatient = 0;

        (doc.fiches || []).forEach(f => {
          Object.entries(f.breakdown || {}).forEach(([k, val]) => {
            if (totalsPatient[k] !== undefined) totalsPatient[k] += (val || 0);
          });
          totalPatient += f.totalGlobal || 0;
        });

        appliquerStyle(ws.getCell(r, 1), EXCEL_STYLES.celluleStandard); ws.getCell(r, 1).value = formaterNomPropre(doc.nomPatient);
        appliquerStyle(ws.getCell(r, 2), EXCEL_STYLES.celluleStandard); ws.getCell(r, 2).value = periodeSejourTexteCourt(doc) || doc.dateHeure || "—";
        colonnesExport.forEach((c, i) => {
          totalsParColonne[c.key] += totalsPatient[c.key] || 0;
          const cell = ws.getCell(r, 3 + i);
          if (!totalsPatient[c.key]) { cell.value = ""; appliquerStyle(cell, EXCEL_STYLES.celluleStandard); }
          else { cell.value = totalsPatient[c.key]; appliquerStyle(cell, EXCEL_STYLES.celluleNombre); }
        });
        { const cell = ws.getCell(r, 3 + colonnesExport.length); cell.value = totalPatient; appliquerStyle(cell, EXCEL_STYLES.celluleTotal); }
        r++;
      });

      // Étape E : GRAND TOTAL, puis réductions/dons si activés dans l'interface
      appliquerStyle(ws.getCell(r, 1), EXCEL_STYLES.grandTotalHtg); ws.getCell(r, 1).value = "GRAND TOTAL";
      appliquerStyle(ws.getCell(r, 2), EXCEL_STYLES.grandTotalHtg);
      colonnesExport.forEach((c, i) => { const cell = ws.getCell(r, 3 + i); cell.value = totalsParColonne[c.key]; appliquerStyle(cell, EXCEL_STYLES.grandTotalNombre); });
      { const cell = ws.getCell(r, 3 + colonnesExport.length); cell.value = grandTotalGeneral; appliquerStyle(cell, EXCEL_STYLES.grandTotalHtg); }
      r++;

      const rabaisVal = appliqueRabais10 ? Math.round(grandTotalGeneral * 0.10) : 0;
      const donsVal = parseFloat(montantDonIntrants) || 0;

      if (rabaisVal > 0) {
        appliquerStyle(ws.getCell(r, 1), EXCEL_STYLES.gras); ws.getCell(r, 1).value = "Réductions 10%";
        const cell = ws.getCell(r, 3 + colonnesExport.length); cell.value = rabaisVal; appliquerStyle(cell, EXCEL_STYLES.celluleTotal);
        r++;
      }
      if (donsVal > 0) {
        appliquerStyle(ws.getCell(r, 1), EXCEL_STYLES.gras); ws.getCell(r, 1).value = "Dons / Intrants";
        const cell = ws.getCell(r, 3 + colonnesExport.length); cell.value = donsVal; appliquerStyle(cell, EXCEL_STYLES.celluleTotal);
        r++;
      }
      if (rabaisVal > 0 || donsVal > 0) {
        appliquerStyle(ws.getCell(r, 1), EXCEL_STYLES.celluleFinaleGras); ws.getCell(r, 1).value = "MONTANT NET DÛ";
        appliquerStyle(ws.getCell(r, 2), EXCEL_STYLES.celluleFinaleGras);
        colonnesExport.forEach((c, i) => appliquerStyle(ws.getCell(r, 3 + i), EXCEL_STYLES.celluleFinaleGras));
        const cell = ws.getCell(r, 3 + colonnesExport.length); cell.value = grandTotalGeneral - rabaisVal - donsVal; appliquerStyle(cell, EXCEL_STYLES.celluleFinaleGras);
        r++;
      }

      // Étape F : largeurs de colonnes, logo CHF flottant au-dessus de l'en-tête (à gauche, avant la ligne du mois), puis téléchargement
      ws.getColumn(1).width = 26;
      ws.getColumn(2).width = 20;
      colonnesExport.forEach((c, i) => { ws.getColumn(3 + i).width = 12; });
      ws.getColumn(3 + colonnesExport.length).width = 16;
      for (let i = 1; i <= 4; i++) ws.getRow(i).height = 20;

      // Ancre le logo entre deux cellules (tl -> br), pas en taille pixel fixe (tl + ext) : { ext }
      // dessine une image flottante de taille absolue positionnée seulement par son coin haut-gauche
      // -- Excel bureau la scale correctement, mais Excel mobile/tablette (et LibreOffice, Google
      // Sheets...) l'interprètent de façon inconsistante et l'affichent tronquée/déformée (signalé :
      // logo correct sur laptop, tronqué sur tablette). Ancrer entre deux cellules (col/row de tl à
      // br, jusqu'à la fin des 4 lignes d'en-tête dimensionnées juste en dessous) donne le même
      // encombrement visuel mais reste correct sur tout lecteur, puisque la taille dépend des
      // cellules elles-mêmes plutôt que d'un pixel absolu.
      //
      // La largeur de la colonne 1 (col 0) ne suit PAS le même ratio px/unité que la hauteur des
      // lignes -- une fraction de colonne fixe ("col: 0.5") écrasait donc légèrement le logo
      // (rond visiblement ovale) dès que la largeur de colonne 1 ou la hauteur des lignes d'en-tête
      // changeait. On calcule ici la largeur exacte à partir des dimensions réelles du
      // PNG (264x300, mesurées une fois) pour que le rendu ne dépende plus d'un ratio à l'oeil.
      const MDW_CALIBRI_11 = 7; // largeur du chiffre le plus large, police par défaut du classeur (aucune police custom définie) -- cf. formule OOXML largeur colonne -> pixels
      const largeurColonne1Px = ((256 * ws.getColumn(1).width + Math.trunc(128 / MDW_CALIBRI_11)) / 256) * MDW_CALIBRI_11;
      const hauteurEnTetePx = [1, 2, 3, 4].reduce((total, i) => total + ws.getRow(i).height, 0) * (4 / 3); // pt -> px (96 dpi)
      const RATIO_LARGEUR_HAUTEUR_LOGO = 264 / 300;
      const logoId = wb.addImage({ base64: LOGO_CHF_BASE64, extension: 'png' });
      // Décalages donnés directement en EMU (9525 par pixel) : passer une fraction de colonne ({ col: 0.5 })
      // fait convertir la largeur par ExcelJS avec un facteur fixe qui ne correspond pas à la vraie largeur
      // de la colonne -> logo écrasé à ~15 % de sa largeur dans le fichier produit.
      const EMU_PAR_PIXEL = 9525;
      const largeurLogoPx = hauteurEnTetePx * RATIO_LARGEUR_HAUTEUR_LOGO;
      const margeLogoPx = virement ? (largeurColonne1Px - largeurLogoPx) / 2 : 0; // centré dans la 1re colonne sur le modèle avec virement
      ws.addImage(logoId, {
        tl: { nativeCol: 0, nativeColOff: Math.round(margeLogoPx * EMU_PAR_PIXEL), nativeRow: 0, nativeRowOff: 0 },
        br: { nativeCol: 0, nativeColOff: Math.round((margeLogoPx + largeurLogoPx) * EMU_PAR_PIXEL), nativeRow: 4, nativeRowOff: 0 }
      });

      const buffer = await wb.xlsx.writeBuffer();
      const blob = new Blob([buffer], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
      const urlTelechargement = URL.createObjectURL(blob);
      const lien = document.createElement('a');
      lien.href = urlTelechargement;
      const now = new Date();
      lien.download = `Lot${numeroLot}_${ongCible.replace(/\s+/g, '_')}_${now.toLocaleDateString('fr-FR').replace(/\//g,'-')}.xlsx`;
      document.body.appendChild(lien);
      lien.click();
      document.body.removeChild(lien);
      setTimeout(() => URL.revokeObjectURL(urlTelechargement), 1000);

      // Étape G : assigne le numéro de lot + verrouille les dossiers (protège contre modification
      // libre et suppression). Idempotent : réimprimer un lot existant réassigne le même numéro.
      const idsExportes = listeDossiersONG.map(d => d.id);
      setVerifications(prev => prev.map(v => idsExportes.includes(v.id) ? { ...v, numeroLot, moisLot: moisLotFinal, verrouilleFacture: true } : v));
      let echecsVerrou = 0;
      await Promise.all(listeDossiersONG.map(async (d) => {
        try { await chf.updateEpisode(d.id, toEpisodeApi({ numeroLot, moisLot: moisLotFinal, verrouilleFacture: true })); }
        catch (e) { if (!e.isOfflineQueue) echecsVerrou++; }
      }));

      showToast(`✅ Lot ${numeroLot} de ${ongCible} : ${listeDossiersONG.length} dossier(s), ${formatPrixEtGdes(grandTotalGeneral)}${echecsVerrou > 0 ? ` — ⚠️ ${echecsVerrou} dossier(s) non enregistré(s), réessaie plus tard` : ''}`, "success");
      setAppliqueRabais10(!!RABAIS_CONTRACTUEL_PAR_ONG[ongCible]);
      setMontantDonIntrants("");
    } catch (error) {
      console.error("Erreur export Excel:", error);
      showToast("Une erreur s'est produite lors de la génération du fichier Excel.", "error");
    }
  };

  // Avant de figer un lot, propose de combiner les dossiers au nom presque identique (AVSI) : une fois le lot
  // généré, ces dossiers sont verrouillés et ne peuvent plus être fusionnés.
  const genererProchainLot = (ongCible) => {
    const eligibles = verifications.filter(v => v.ongPartenaire === ongCible && (v.status || 'archived') === 'archived' && v.numeroLot == null && !v.verrouilleFacture);
    if (eligibles.length === 0) { showToast(`Aucun nouveau dossier en attente pour ${ongCible}.`, "error"); return; }
    if (doublonsProbables.length > 0) { setModalDoublonsOuvert(true); return; }
    confirmerGenerationLot(ongCible);
  };

  const confirmerGenerationLot = (ongCible) => {
    const eligibles = verifications.filter(v => v.ongPartenaire === ongCible && (v.status || 'archived') === 'archived' && v.numeroLot == null && !v.verrouilleFacture);
    if (eligibles.length === 0) { showToast(`Aucun nouveau dossier en attente pour ${ongCible}.`, "error"); return; }
    const prochainNumero = prochainNumeroLot(ongCible);
    const totalEstime = eligibles.reduce((s, v) => s + (v.totalGlobal || 0), 0);
    setConfirmModal({
      titre: `📦 Générer le Lot ${prochainNumero} pour ${ongCible} ?`,
      message: `${eligibles.length} dossier(s) seront inclus, pour un total d'environ ${formatPrixEtGdes(totalEstime)}, facturés sur ${formaterMoisFr(moisLotChoisi)}. Une fois généré, ce lot sera figé : ces dossiers ne seront plus jamais repris automatiquement dans un futur lot.`,
      confirmLabel: `📦 Générer le Lot ${prochainNumero}`,
      onConfirm: () => {
        setConfirmModal(null);
        enregistrerAudit('generation_lot', { ongPartenaire: ongCible, numeroLot: prochainNumero, moisLot: moisLotChoisi, nombreDossiers: eligibles.length, totalEstime, dossiers: eligibles.map(v => ({ id: v.id, nomPatient: v.nomPatient, totalGlobal: v.totalGlobal || null })) });
        genererFichierExcelPourLot(ongCible, eligibles.map(v => v.id), prochainNumero, moisLotChoisi);
      },
      onCancel: () => setConfirmModal(null)
    });
  };

  // Rattache rétroactivement, SANS régénérer ni retélécharger de fichier (il a déjà été envoyé
  // manuellement au partenaire), les dossiers déjà verrouillés par l'ancien système à un numéro de
  // lot — pour que la numérotation future (via "Générer le prochain lot") reparte juste après.
  const rattacherOrphelinsAUnLot = (ongCible) => {
    const orphelins = verifications.filter(v => v.ongPartenaire === ongCible && (v.status || 'archived') === 'archived' && v.numeroLot == null && v.verrouilleFacture);
    if (orphelins.length === 0) return;
    const numero = prochainNumeroLot(ongCible);
    setConfirmModal({
      titre: `Rattacher ces ${orphelins.length} dossier(s) déjà envoyés au Lot ${numero} ?`,
      message: `Ces dossiers ont déjà été envoyés à ${ongCible} avant la mise en place des lots. Aucun fichier ne sera regénéré ni téléchargé ici — on marque juste qu'ils correspondent au Lot ${numero}, pour que le prochain lot généré démarre à ${numero + 1}.`,
      confirmLabel: `Rattacher au Lot ${numero}`,
      onConfirm: async () => {
        setConfirmModal(null);
        setVerifications(prev => prev.map(v => orphelins.some(o => o.id === v.id) ? { ...v, numeroLot: numero } : v));
        let echecs = 0;
        await Promise.all(orphelins.map(async (v) => {
          try { await chf.updateEpisode(v.id, toEpisodeApi({ numeroLot: numero })); }
          catch (e) { if (!e.isOfflineQueue) echecs++; }
        }));
        showToast(`Lot ${numero} créé rétroactivement avec ${orphelins.length} dossier(s)${echecs > 0 ? ` — ⚠️ ${echecs} non enregistré(s), réessaie` : ''}`, "success");
      },
      onCancel: () => setConfirmModal(null)
    });
  };

  const reimprimerLot = (ongCible, numeroLot) => {
    const idsLot = verifications.filter(v => v.ongPartenaire === ongCible && v.numeroLot === numeroLot).map(v => v.id);
    if (idsLot.length === 0) { showToast("Lot introuvable.", "error"); return; }
    genererFichierExcelPourLot(ongCible, idsLot, numeroLot);
  };

  // Une paire de dossiers au nom proche, avec les boutons de fusion -- utilisée à la fois dans l'encadré
  // orange de la zone "dossiers en attente" (fusion directe, sans ouvrir aucun dossier) et dans la fenêtre
  // qui s'ouvre quand on clique sur "Générer le prochain lot".
  const rendrePaireDoublon = (paire) => {
    const { a, b } = paire;
    const fusionPossible = [a, b].every(v => v.numeroLot == null && !v.verrouilleFacture && (v.status || 'archived') === 'archived');
    const carte = (v) => (
      <div className="flex-1 min-w-0 bg-white border rounded-lg p-2 text-[11px]">
        <p className="font-black text-gray-800 truncate">{v.nomPatient}</p>
        <p className="text-gray-600">{ventilationDossier(v).map(x => x.label).join(' + ') || 'vide'} — {(v.fiches || []).length} fiche{(v.fiches || []).length > 1 ? 's' : ''}</p>
        <p className="font-mono text-gray-700">{formatPrix(v.totalGlobal || 0)} · {v.numeroLot != null ? `Lot ${v.numeroLot}` : 'sans lot'}{v.dateEntreePourTri && v.dateEntreePourTri !== '9999-12-31' ? ` · ${v.dateEntreePourTri.split('-').reverse().slice(0, 2).join('/')}` : ''}</p>
      </div>
    );
    const ignorer = <button onClick={() => setDoublonsIgnores(l => [...l, cleDoublon(paire)])} className="border text-[10px] font-bold px-2 py-1 rounded bg-white">Deux personnes différentes</button>;
    return (
      <div key={cleDoublon(paire)} className="border rounded-lg p-2 space-y-1.5 bg-amber-50/40">
        <div className="flex gap-2">{carte(a)}{carte(b)}</div>
        {fusionPossible ? (
          <div className="flex flex-wrap gap-1.5">
            <button disabled={fusionEnCours || !peutModifier} onClick={() => fusionnerDossiers(a, b)} className="bg-emerald-700 text-white text-[10px] font-bold px-2 py-1 rounded disabled:opacity-40">🔗 Fusionner dans « {a.nomPatient} »</button>
            <button disabled={fusionEnCours || !peutModifier} onClick={() => fusionnerDossiers(b, a)} className="bg-emerald-700 text-white text-[10px] font-bold px-2 py-1 rounded disabled:opacity-40">🔗 Fusionner dans « {b.nomPatient} »</button>
            {ignorer}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-[10px] text-amber-800">L'un est suspendu ou verrouillé : fusion impossible ici, vérifie à la main.</p>
            {ignorer}
          </div>
        )}
      </div>
    );
  };

  // Fusionne `retirer` dans `garder` : le dossier gardé conserve son nom et son identifiant, reçoit les fiches de
  // l'autre (ajoutées à la suite, renumérotées 1..n) et son total est recalculé ; l'autre dossier est supprimé
  // (le serveur en garde une copie complète dans episodes_supprimes). Seulement entre dossiers sans lot,
  // sans ouvrir aucun des deux dossiers.
  // Clé d'un séjour (fiche d'hébergement) : mêmes dates et même type de lit = même séjour.
  const cleSejourFiche = (f) => f && f.exeat ? [f.exeat.dateEntree, f.exeat.dateSortie, f.exeat.typeLit, f.exeat.multiPeriode ? [f.exeat.dateEntree2, f.exeat.dateSortie2, f.exeat.typeLit2].join('/') : ''].join('|') : null;
  const fusionnerDossiers = async (garder, retirer) => {
    if (fusionEnCours) return;
    if (garder.numeroLot != null || retirer.numeroLot != null || garder.verrouilleFacture || retirer.verrouilleFacture) { showToast("Fusion impossible : un des dossiers est déjà dans un lot.", "error"); return; }
    const parNumero = (a, b) => (a.numeroFiche || 0) - (b.numeroFiche || 0);
    const fichesGarder = [...(garder.fiches || [])].sort(parNumero);
    // Même séjour dans les deux dossiers (mêmes dates, même lit) = un seul hébergement facturé : la fiche
    // d'hébergement du dossier retiré n'est pas reprise. Un séjour différent est gardé (et signalé).
    const sejoursGardes = new Set(fichesGarder.map(cleSejourFiche).filter(Boolean));
    const fichesRetirerTriees = [...(retirer.fiches || [])].sort(parNumero);
    const hebergementsEnDouble = fichesRetirerTriees.filter(f => { const k = cleSejourFiche(f); return k && sejoursGardes.has(k); });
    const hebergementsDifferents = fichesRetirerTriees.filter(f => { const k = cleSejourFiche(f); return k && !sejoursGardes.has(k); }).length > 0 && sejoursGardes.size > 0;
    const fichesReprises = fichesRetirerTriees.filter(f => !hebergementsEnDouble.includes(f));
    const fiches = [...fichesGarder, ...fichesReprises].map((f, i) => ({ ...f, numeroFiche: i + 1 }));
    const total = fiches.reduce((somme, f) => somme + (Number(f.totalGlobal) || 0), 0);
    const montantDoublon = hebergementsEnDouble.reduce((somme, f) => somme + (Number(f.totalGlobal) || 0), 0);
    if (!confirm(`Fusionner « ${retirer.nomPatient} » dans « ${garder.nomPatient} » ?\n\n${fichesReprises.length} fiche(s) de « ${retirer.nomPatient} » passent dans « ${garder.nomPatient} » (nom conservé), puis « ${retirer.nomPatient} » est supprimé.`
      + (hebergementsEnDouble.length > 0 ? `\n\n🛏️ Même séjour dans les deux dossiers : un seul hébergement est gardé (celui de « ${garder.nomPatient} »). La fiche d'hébergement en double de « ${retirer.nomPatient} » (${formatPrix(montantDoublon)}) n'est pas reprise.` : '')
      + (hebergementsDifferents ? `\n\n⚠️ Les deux dossiers ont un hébergement avec des dates différentes : les deux sont gardés — vérifie après la fusion.` : '')
      + `\n\nTotal après fusion : ${formatPrix(total)}.`)) return;
    // Si le dossier gardé n'a pas de date de séjour mais l'autre oui, il hérite de la sienne (tri des lots).
    const sansDate = (d) => !d || d === '9999-12-31';
    const champsSejour = (sansDate(garder.dateEntreePourTri) && !sansDate(retirer.dateEntreePourTri)) ? { dateEntreePourTri: retirer.dateEntreePourTri, periodeSejourString: retirer.periodeSejourString } : {};
    setFusionEnCours(true);
    try {
      await chf.updateEpisode(garder.id, toEpisodeApi({ fiches, totalGlobal: total, ...champsSejour }));
      await chf.deleteEpisode(retirer.id);
      setVerifications(prev => prev.filter(v => v.id !== retirer.id).map(v => v.id === garder.id ? { ...v, fiches, totalGlobal: total, ...champsSejour } : v));
      enregistrerAudit('fusion_dossiers', { dossierGardeId: garder.id, nomGarde: garder.nomPatient, dossierRetireId: retirer.id, nomRetire: retirer.nomPatient, nombreFiches: fiches.length, totalGlobal: total, hebergementsEnDoubleIgnores: hebergementsEnDouble.length, montantHebergementIgnore: montantDoublon });
      showToast(`✅ ${retirer.nomPatient} fusionné dans ${garder.nomPatient} (${fiches.length} fiches, ${formatPrix(total)}${hebergementsEnDouble.length > 0 ? `, hébergement en double ignoré : ${formatPrix(montantDoublon)}` : ''})`, "success");
    } catch (error) {
      showToast("Fusion échouée : " + error.message + " — recharge la page pour vérifier l'état des deux dossiers.", "error");
    }
    setFusionEnCours(false);
  };

  // Retire un dossier de son lot : redevient libre, sera repris au prochain "Générer le prochain
  // lot" pour ce partenaire — jamais automatiquement dans un autre lot déjà existant.
  const retirerDossierDuLot = (dossier) => {
    setConfirmModal({
      titre: `Retirer ${dossier.nomPatient} du Lot ${dossier.numeroLot} ?`,
      message: `Ce dossier redeviendra libre et sera inclus dans le PROCHAIN lot généré pour ${dossier.ongPartenaire}, pas dans celui-ci. Si ce lot a déjà été envoyé au partenaire, réimprime-le après pour qu'il reçoive la version sans ce dossier.`,
      confirmLabel: "Retirer du lot",
      danger: true,
      onConfirm: async () => {
        setConfirmModal(null);
        setVerifications(prev => prev.map(v => v.id === dossier.id ? { ...v, numeroLot: null, verrouilleFacture: false } : v));
        try {
          await chf.updateEpisode(dossier.id, toEpisodeApi({ numeroLot: null, verrouilleFacture: false }));
          showToast(`${dossier.nomPatient} retiré du Lot ${dossier.numeroLot}`, "success");
        } catch (error) {
          if (error.isOfflineQueue) showToast("📴 Changement enregistré hors ligne", "info");
          else showToast("Erreur: " + error.message, "error");
        }
      },
      onCancel: () => setConfirmModal(null)
    });
  };

  // Ajoute un dossier libre (jamais encore loté) à un lot déjà existant. Ne propose que des
  // dossiers sans numeroLot — un dossier déjà dans un lot ne peut donc jamais se retrouver dans deux
  // lots à la fois (il faut d'abord le retirer de l'un avant de pouvoir l'ajouter à l'autre).
  const ajouterDossierAuLot = async (idDossier, numeroLot, ongCible) => {
    const dossier = verifications.find(v => v.id === idDossier);
    const dossierDuLotExistant = verifications.find(v => v.ongPartenaire === ongCible && v.numeroLot === numeroLot);
    if (dossierDuLotExistant?.lotVerrouille) { showToast(`🔒 Le Lot ${numeroLot} est verrouillé (déjà approuvé) — impossible d'y ajouter un nouveau dossier.`, "error"); return; }
    // Hérite du mois déjà assigné au lot existant (celui d'un autre dossier déjà dedans), pour rester
    // cohérent -- ce dossier rejoint un lot déjà figé, pas question de lui donner un autre mois.
    const moisLotExistant = dossierDuLotExistant?.moisLot || null;
    setVerifications(prev => prev.map(v => v.id === idDossier ? { ...v, numeroLot, moisLot: moisLotExistant, verrouilleFacture: true } : v));
    try {
      await chf.updateEpisode(idDossier, toEpisodeApi({ numeroLot, moisLot: moisLotExistant, verrouilleFacture: true }));
      enregistrerAudit('ajout_dossier_lot', { dossierId: idDossier, nomPatient: dossier?.nomPatient || null, ongPartenaire: ongCible, numeroLot, totalGlobal: dossier?.totalGlobal || null });
      showToast(`${dossier?.nomPatient || 'Dossier'} ajouté au Lot ${numeroLot}`, "success");
    } catch (error) {
      if (error.isOfflineQueue) showToast("📴 Changement enregistré hors ligne", "info");
      else showToast("Erreur: " + error.message, "error");
    }
  };

  // Verrouille/déverrouille un lot déjà approuvé par le partenaire : une fois verrouillé, on ne peut
  // plus y ajouter de nouveau dossier (le bouton "Ajouter un dossier libre" disparaît pour ce lot),
  // pour ne jamais faire dévier un lot de ce qui a réellement été envoyé et approuvé.
  const toggleVerrouLot = async (numeroLot, ongCible, verrouille) => {
    const idsLot = verifications.filter(v => v.ongPartenaire === ongCible && v.numeroLot === numeroLot).map(v => v.id);
    setVerifications(prev => prev.map(v => idsLot.includes(v.id) ? { ...v, lotVerrouille: verrouille } : v));
    let echecs = 0;
    await Promise.all(idsLot.map(async (id) => {
      try { await chf.updateEpisode(id, toEpisodeApi({ lotVerrouille: verrouille })); }
      catch (e) { if (!e.isOfflineQueue) echecs++; }
    }));
    showToast(`${verrouille ? '🔒 Lot verrouillé' : '🔓 Lot déverrouillé'}${echecs > 0 ? ` — ⚠️ ${echecs} dossier(s) non enregistré(s), réessaie` : ''}`, "success");
  };


  // Corps HTML (sans doctype/head/style) d'un reçu de fiche -- extrait pour pouvoir l'imprimer seul
  // OU enchaîné avec d'autres fiches/dossiers (impression groupée pour tout un lot).
  const nomTypeLit = (typeLit) => CONFIG_LITS[typeLit]?.nom || typeLit;

  // Impression d'un dossier entier (beaucoup de petites fiches à la suite) -- on ne répète pas ce qui ne change
  // pas d'une fiche à l'autre :
  //  - afficherEntete:false retire le bloc logo/nom/adresse/téléphone ;
  //  - compact:true retire aussi la ligne patient/partenaire et le n° de dossier (l'en-tête du tableau
  //    Désignation/Qté/Prix/Total reste sur CHAQUE fiche) -- le n° de fiche passe sur la ligne du total ;
  //  - afficherPied:false retire le "Merci de votre visite" (gardé seulement sous la dernière fiche).
  const genererCorpsFiche = (dossier, fiche, { afficherTotalDossier, afficherSejour, afficherEntete = true, compact = false, afficherPied = true } = {}) => {
    const sejourPatient = (afficherSejour && dossier.periodeSejourString && dossier.periodeSejourString !== '—')
      ? `<div class="info info-patient"><span>Séjour : ${echapperHTML(dossier.periodeSejourString)}</span></div>` : '';
    const lignesDetaillees = fiche.rawState?.lignesCalcul || [];
    const hasLignes = lignesDetaillees.length > 0;
    const lignesHTML = hasLignes ? lignesDetaillees.map(l => `<tr><td>${echapperHTML(l.nom)}</td><td class="qte">${l.qte}</td><td class="prix">${formatPrix(l.prix)}</td><td class="sous-total">${formatPrix(l.qte * l.prix)}</td></tr>`).join('') : '';
    const fallbackHTML = !hasLignes ? Object.entries(fiche.breakdown || {}).filter(([key, val]) => val > 0).map(([key, val]) => {
      const cat = CATEGORIES_LISTE.find(c => c.key === key);
      const label = cat ? cat.label : key;
      if (key === 'hospit' && fiche.exeat) { return `<tr><td>Hébergement — ${echapperHTML(nomTypeLit(fiche.exeat.typeLit))} (${fiche.exeat.nbJours}j)</td><td class="qte">${fiche.exeat.nbJours}</td><td class="prix">${formatPrix(fiche.exeat.prixParJour)}</td><td class="sous-total">${formatPrix(val)}</td></tr>`; }
      return `<tr><td>${label}</td><td class="qte">1</td><td class="prix">${formatPrix(val)}</td><td class="sous-total">${formatPrix(val)}</td></tr>`;
    }).join('') : '';
    const enteteHTML = afficherEntete ? `<div class="entete"><img class="logo-entete" src="${LOGO_CHF_BASE64}" alt="Logo CHF"/><h1>CHF</h1><p>Centre Hospitalier de Fontaine</p><p>#13, Fontaine Duvivier, Cité Soleil</p><p>Tél: (509) 3647-0563 / 2226-8900</p></div>` : '';
    const identiteHTML = compact ? '' : `<div class="info"><span>Patient: ${echapperHTML(formaterNomPropre(dossier.nomPatient))}</span><span>${dossier.typePatient === 'ONG' ? `Partenaire : ${echapperHTML(dossier.ongPartenaire || 'N/R')}` : 'Privé'}</span></div><div class="info"><span>Fiche N°${fiche.numeroFiche}</span></div><div class="info info-patient"><span>📁 ${echapperHTML(dossier.numDossier || 'N/R')}</span></div>`;
    return `${enteteHTML}${identiteHTML}${sejourPatient}${fiche.exeat ? `<p style="font-size:14px; margin:2px 0;"><strong>Séjour (${echapperHTML(nomTypeLit(fiche.exeat.typeLit))}):</strong> ${fiche.exeat.dateEntree.split('-').reverse().slice(0,2).join('/')} → ${fiche.exeat.dateSortie.split('-').reverse().slice(0,2).join('/')}</p>` : ''}<table><colgroup><col style="width:44%"><col style="width:8%"><col style="width:22%"><col style="width:26%"></colgroup><thead><tr><th>Désignation</th><th class="qte">Qté</th><th class="prix">Prix</th><th class="sous-total">Total</th></tr></thead><tbody>${hasLignes ? lignesHTML : fallbackHTML}</tbody></table>${compact ? `<div class="total total-compact"><span>Fiche N°${fiche.numeroFiche}</span><span>${formatPrix(fiche.totalGlobal)}</span></div>` : `<div class="total">TOTAL FICHE : ${formatPrix(fiche.totalGlobal)}</div>`}${afficherTotalDossier ? `<div class="total-dossier">TOTAL DOSSIER : ${formatPrix(dossier.totalGlobal || 0)}<br/><span style="font-size:18px;">${formatGourdes(dossier.totalGlobal || 0).replace(/,00$/, '')} Gdes</span></div>` : ''}${fiche.solde && fiche.solde > 0 ? `<p style="font-size:16px; color:red;"><strong>Solde restant :</strong> ${formatPrix(fiche.solde)}</p>` : ''}${afficherPied ? `<div class="footer">Merci de votre visite !<br/>CHF Système Hospitalier – ${new Date().getFullYear()}</div>` : ''}`;
  };

  // Marge de page à 0 : le navigateur n'imprime son en-tête/pied (titre, date, adresse du site, n° de
  // page) que dans une marge non nulle -- le décalage visuel est reporté en padding sur le body.
  const STYLE_FICHE = `@page{size:100mm 297mm;margin:0;}body{font-family:'Courier New',monospace;font-size:18px;color:#000;background:white;margin:0 auto;padding:3mm 0;width:82mm;}.entete{position:relative;text-align:center;border-bottom:2px dashed #000;padding-bottom:3px;margin-bottom:4px;}.logo-entete{position:absolute;top:0;left:0;width:36px;height:36px;object-fit:contain;}.entete h1{font-size:29px;margin:1px 0;}.entete p{margin:0;font-size:17px;}.info{display:flex;flex-wrap:wrap;justify-content:space-between;font-weight:bold;font-size:17px;margin-bottom:2px;}.info span:last-child{white-space:nowrap;margin-left:6px;}table{width:100%;border-collapse:collapse;margin:3px 0;font-size:17px;table-layout:fixed;}td{word-wrap:break-word;}th,td{padding:2px 4px;text-align:left;border-bottom:1px dotted #ccc;}th{border-bottom:2px solid #000;font-size:16px;text-transform:uppercase;}.total{font-weight:bold;font-size:23px;text-align:right;border-top:3px solid #000;padding-top:3px;margin-top:3px;}.footer{margin-top:4px;font-size:14px;text-align:center;border-top:1px dashed #ccc;padding-top:3px;color:#555;}.qte{text-align:center;}.prix,.sous-total{text-align:right;}.info-patient{font-size:16px;margin-bottom:2px;}.separation-fiche{border-top:2px dashed #000;margin:5px 0;}.total-compact{display:flex;justify-content:space-between;font-size:20px;padding-top:1px;margin-top:1px;border-top:2px solid #000;}.separation-compacte{border-top:1px dashed #999;margin:3px 0;}.total-dossier{font-weight:bold;font-size:23px;text-align:right;border-top:2px double #000;padding-top:3px;margin-top:3px;}`;

  // Cale la hauteur de page sur celle du reçu au lieu des 297mm fixes : sinon l'imprimante fait avancer
  // du papier blanc après le dernier total. Au-delà de 297mm, on garde la pagination normale.
  const regleDePageRecu = (hauteurMm) => `@page{size:100mm ${hauteurMm}mm;margin:0;}`;

  const ajusterHauteurPageRecu = (doc) => {
    let hauteurMm = 297;
    try {
      const mesure = Math.ceil(doc.body.getBoundingClientRect().height * 25.4 / 96) + 3;
      if (mesure < 297) hauteurMm = mesure;
      const style = doc.createElement('style');
      style.textContent = regleDePageRecu(hauteurMm);
      doc.head.appendChild(style);
    } catch (e) { console.warn('Ajustement de la hauteur du reçu impossible :', e); }
    return hauteurMm;
  };

  const imprimerFiche = (fiche) => {
    const estLaDerniereFiche = fiche.numeroFiche === Math.max(...(focusedVerif.fiches || []).map(f => f.numeroFiche || 0));
    const numerosTries = (focusedVerif.fiches || []).map(f => f.numeroFiche || 0).sort((a, b) => a - b);
    const afficherSejour = numerosTries.length === 1 || fiche.numeroFiche === numerosTries[numerosTries.length - 2];
    const contenu = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Fiche N°${fiche.numeroFiche}</title><style>${STYLE_FICHE}</style></head><body>${genererCorpsFiche(focusedVerif, fiche, { afficherTotalDossier: estLaDerniereFiche, afficherSejour })}</body></html>`;
    const win = window.open('', '_blank', 'width=500,height=700');
    if (!win) { showToast("Impression bloquée par le navigateur. Réessaie en cliquant sur Imprimer — si ça ne marche toujours pas, demande à quelqu'un de vérifier les réglages.", "error"); return; }
    win.document.write(contenu); win.document.close(); win.focus(); setTimeout(() => { ajusterHauteurPageRecu(win.document); win.print(); }, 500);
  };

  // Imprime le reçu de CHAQUE fiche de CHAQUE dossier d'un lot, en un seul clic -- les fiches d'un
  // même patient sortent à la suite sur la même bande (séparées par un simple trait pointillé).
  //
  // Pourquoi un document réimprimé en boucle plutôt qu'un seul document multi-pages (ancienne
  // version, voir historique git) : un saut de page CSS (page-break-after) ne crée qu'une nouvelle
  // PAGE à l'intérieur d'un même JOB d'impression -- la plupart des pilotes d'imprimantes tickets ne
  // coupent le papier qu'à la fin du JOB, pas à chaque saut de page interne. Résultat rapporté : tout
  // le lot sortait d'une traite, sans coupe entre deux patients. En imprimant chaque patient comme un
  // job séparé (un seul patient par appel à print()), l'imprimante termine et coupe réellement après
  // chaque patient avant de recevoir le job suivant -- la coupe automatique en fin de job est quasi
  // universelle sur ce type d'imprimante.
  //
  // Pourquoi une fenêtre (window.open) plutôt qu'un iframe caché : imprimé depuis un iframe, Chrome
  // ajoutait quand même son en-tête/pied (titre, date, adresse du site, n° de page) malgré
  // @page{margin:0}, constaté sur des impressions réelles. Une seule fenêtre est ouverte au clic (pas
  // de blocage des popups) et réécrite pour chaque patient.
  const imprimerTousLesRecusDuLot = (dossiers) => {
    if (!dossiers || dossiers.length === 0) { showToast("Aucun dossier dans ce lot.", "error"); return; }
    const patients = dossiers.filter(d => (d.fiches || []).length > 0);
    if (patients.length === 0) { showToast("Aucune fiche à imprimer dans ce lot.", "error"); return; }

    const win = window.open('', '_blank', 'width=500,height=700');
    if (!win) { showToast("Impression bloquée par le navigateur. Réessaie en cliquant sur Imprimer — si ça ne marche toujours pas, demande à quelqu'un de vérifier les réglages.", "error"); return; }

    const imprimerUnPatient = (index) => {
      if (win.closed) {
        if (index < patients.length) showToast(`Impression interrompue (fenêtre fermée) — ${index} reçu(s) sur ${patients.length} envoyé(s).`, "info");
        return;
      }
      if (index >= patients.length) {
        win.close();
        showToast(`🖨️ ${patients.length} reçu(s) de patient envoyé(s) à l'impression.`, "success");
        return;
      }
      const d = patients[index];
      const fiches = [...(d.fiches || [])].sort((a, b) => (a.numeroFiche || 0) - (b.numeroFiche || 0));
      // La dernière fiche porte le TOTAL DOSSIER : la date de séjour va sur l'avant-dernière (ou sur
      // l'unique fiche si le dossier n'en a qu'une, sinon elle n'apparaîtrait nulle part).
      const indexSejour = fiches.length === 1 ? 0 : fiches.length - 2;
      const corps = fiches.map((f, i) => genererCorpsFiche(d, f, { afficherTotalDossier: i === fiches.length - 1, afficherSejour: i === indexSejour, afficherEntete: i === 0, compact: i > 0, afficherPied: i === fiches.length - 1 })).join('<div class="separation-compacte"></div>');
      const contenu = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Reçu - ${echapperHTML(formaterNomPropre(d.nomPatient))}</title><style>${STYLE_FICHE}</style></head><body>${corps}</body></html>`;
      let dejaEnchaine = false;
      const passerAuSuivant = () => { if (dejaEnchaine) return; dejaEnchaine = true; imprimerUnPatient(index + 1); };
      win.document.open(); win.document.write(contenu); win.document.close();
      // Petit délai pour la mise en page (logo inclus) avant de mesurer la hauteur et d'imprimer.
      setTimeout(() => {
        // Filet de sécurité programmé D'ABORD, avant tout appel risqué ci-dessous : si print() lève
        // une exception sur une config donnée (imprimante occupée, dialogue déjà ouvert...), ce filet
        // doit quand même se déclencher -- sinon la boucle s'arrête net sans erreur visible dès le
        // premier patient qui pose problème (bug constaté : un throw AVANT ce setTimeout empêchait le
        // filet de s'armer du tout).
        setTimeout(passerAuSuivant, 2500);
        try {
          // Écouteur ajouté APRÈS document.write : document.open() efface ceux de la fenêtre.
          win.addEventListener('afterprint', passerAuSuivant, { once: true });
          ajusterHauteurPageRecu(win.document);
          win.focus();
          win.print();
        } catch (e) {
          console.error('Impression du lot : échec pour', d.nomPatient, e);
        }
      }, 300);
    };
    imprimerUnPatient(0);
  };

  // Reproduction fidele du formulaire papier d'admission du CHF (logo, en-tete, grille "Services /
  // Lit Hospit. / Laboratoire..." avec colonnes $) -- chaque case vide affiche "$" comme sur le papier ;
  // premiere et derniere colonne affichent le montant de la categorie, GRAND TOTAL pareil.
  // "Personne Responsable" = le partenaire qui prend en charge le patient.
  // Extrait le corps HTML (sans doctype/head/style) pour pouvoir l'imprimer seul OU enchaine avec
  // d'autres dossiers (impression groupee pour tout un lot, une page par dossier).
  const genererCorpsFormulaireCHF = (dossier) => {
    const cumul = cumulPourFormulaireCHF(dossier);
    const totalFormulaire = Object.values(cumul).reduce((a, b) => a + b, 0);
    const totalReelDossier = dossier.totalGlobal || 0;
    const ecartCategoriesHorsFormulaire = Math.round((totalReelDossier - totalFormulaire) * 100) / 100;
    const personneResponsable = dossier.typePatient === 'ONG' ? (dossier.ongPartenaire || 'N/R') : 'Privé (patient/famille)';

    const celluleMontant = (montant, estColonneRemplie) => (estColonneRemplie && montant > 0) ? `<span class="montant">${formatPrix(montant)}</span>` : `<span class="dollar">$ Haïtien</span>`;
    const ligneTableau = (label, montant) => `<tr><td class="lbl">${echapperHTML(label)}</td>${Array.from({ length: NB_COLONNES_MONTANT_FORMULAIRE }, (_, i) => `<td class="mnt">${celluleMontant(montant, i === 0 || i === NB_COLONNES_MONTANT_FORMULAIRE - 1)}</td>`).join('')}</tr>`;

    const lignesHTML = LIGNES_FORMULAIRE_CHF.map(l => ligneTableau(l.label, cumul[l.key])).join('');
    const ligneGrandTotal = `<tr class="grand-total"><td class="lbl">GRAND TOTAL</td>${Array.from({ length: NB_COLONNES_MONTANT_FORMULAIRE }, (_, i) => `<td class="mnt">${celluleMontant(totalFormulaire, i === 0 || i === NB_COLONNES_MONTANT_FORMULAIRE - 1)}</td>`).join('')}</tr>`;

    const champ = (label, valeur, large) => `<span class="champ${large ? ' large' : ''}"><span class="lbl-champ">${echapperHTML(label)}</span><span class="val-champ">${valeur ? echapperHTML(valeur) : '&nbsp;'}</span></span>`;

    const nomPatientPropre = formaterNomPropre(dossier.nomPatient);
    const corps = `<div class="entete">
        <img src="${LOGO_CHF_BASE64}" alt="Logo CHF" />
        <div class="entete-texte">
          <h1>CENTRE HOSPITALIER DE FONTAINE</h1>
          <p>#13, Fontaine Duvivier, Cité Soleil, HAITI</p>
          <p>Tels: (+509) 3647-0563 / (+509) 4609-4893 / (+509) 4654-2552</p>
          <p class="email">chfcentrehospitalierdefontaine@gmail.com</p>
        </div>
      </div>
      <div class="champs">
        <div class="ligne-champs">${champ('Nom', nomPatientPropre)}${champ('Prénom', '', true)}</div>
        <div class="ligne-champs">${champ('Age', '')}${champ('Sexe', '')}</div>
        <div class="ligne-champs">${champ('Statut Matrimonial', '', true)}</div>
        <div class="ligne-champs">${champ("Date D'admission", dateAdmissionFormulaireCHF(dossier), true)}</div>
        <div class="ligne-champs">${champ('Personne Responsable', personneResponsable, true)}</div>
        <div class="ligne-champs">${champ('Phone', dossier.telephone, true)}</div>
      </div>
      <table><tbody>${lignesHTML}${ligneGrandTotal}</tbody></table>`;
    return { corps, ecartCategoriesHorsFormulaire, nomPatientPropre };
  };

  // Tailles vérifiées par mesure réelle (headless Chromium, impression PDF -- pas une estimation) :
  // tient sur 1 seule page A4 même dans le pire cas (les 20 catégories de LIGNES_FORMULAIRE_CHF
  // toutes facturées en même temps sur un même dossier, ce qui n'arrive jamais en pratique).
  // Resserré par rapport à la version originale (calée sur 17 catégories) suite à l'ajout de
  // Délivrance/Radiographie/Visite qui faisait déborder le formulaire sur une 2e page.
  const STYLE_FORMULAIRE_CHF = `
      @page{size:A4;margin:12mm 16mm;}
      body{font-family:'Times New Roman',Georgia,serif;color:#000;font-size:14px;}
      .entete{display:flex;align-items:center;justify-content:center;gap:16px;border-bottom:3px solid #000;padding-bottom:8px;margin-bottom:12px;position:relative;}
      .entete img{width:56px;height:56px;object-fit:contain;position:absolute;right:0;top:2px;}
      .entete-texte{text-align:center;}
      .entete-texte h1{font-size:23px;margin:0;letter-spacing:0.5px;font-weight:bold;}
      .entete-texte p{margin:1px 0;font-size:11px;}
      .entete-texte p.email{font-size:9px;color:#999;}
      .champs{margin-bottom:10px;font-size:13px;}
      .ligne-champs{display:flex;flex-wrap:wrap;gap:0 30px;margin-bottom:6px;}
      .champ{display:inline-flex;align-items:baseline;gap:7px;}
      .champ.large{flex:1;}
      .lbl-champ{font-weight:bold;white-space:nowrap;}
      .val-champ{border-bottom:1px dotted #000;min-width:170px;flex:1;display:inline-block;padding:1.5px 3px;line-height:1.4;}
      .champ.large .val-champ{min-width:350px;}
      table{width:100%;border-collapse:collapse;margin-top:6px;table-layout:fixed;}
      th,td{border:1px solid #000;color:#000;}
      td.lbl{text-align:left;width:16%;font-weight:bold;font-size:12.5px;padding:6.5px 9px;}
      td.mnt{text-align:center;width:${(84 / NB_COLONNES_MONTANT_FORMULAIRE).toFixed(1)}%;padding:6.5px 4px;}
      .dollar{color:#555;font-size:12px;}
      .montant{font-weight:bold;font-size:11px;white-space:nowrap;}
      tr.grand-total td.lbl{font-size:14px;}
      .page-formulaire{page-break-after:always;}
      .page-formulaire:last-child{page-break-after:auto;}`;

  const imprimerFormulaireCHF = (dossier) => {
    const { corps, ecartCategoriesHorsFormulaire, nomPatientPropre } = genererCorpsFormulaireCHF(dossier);
    if (ecartCategoriesHorsFormulaire !== 0) {
      showToast(`⚠️ Ce Rapport Dioumitrie ne couvre pas toutes les catégories facturées à ${dossier.nomPatient} : ${formatPrix(Math.abs(ecartCategoriesHorsFormulaire))} de plus dans le dossier complet — vérifie l'onglet Dossiers pour le détail.`, "info");
    }
    const contenu = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Rapport Dioumitrie - ${echapperHTML(nomPatientPropre)}</title><style>${STYLE_FORMULAIRE_CHF}</style></head><body>${corps}</body></html>`;
    const win = window.open('', '_blank', 'width=850,height=1100');
    if (!win) { showToast("Impression bloquée par le navigateur. Réessaie en cliquant sur Imprimer — si ça ne marche toujours pas, demande à quelqu'un de vérifier les réglages.", "error"); return; }
    win.document.write(contenu); win.document.close(); win.focus(); setTimeout(() => win.print(), 500);
  };

  // Imprime le Rapport Dioumitrie de TOUS les dossiers d'un lot d'affilee, un par page --
  // pratique pour preparer tous les rapports d'un coup avant l'envoi du lot.
  const imprimerFormulaireCHFPourLot = (dossiers) => {
    if (!dossiers || dossiers.length === 0) { showToast("Aucun dossier dans ce lot.", "error"); return; }
    const dossiersIncomplets = [];
    const pages = dossiers.map(d => {
      const { corps, ecartCategoriesHorsFormulaire } = genererCorpsFormulaireCHF(d);
      if (ecartCategoriesHorsFormulaire !== 0) dossiersIncomplets.push(d.nomPatient);
      return `<div class="page-formulaire">${corps}</div>`;
    }).join('');
    if (dossiersIncomplets.length > 0) {
      showToast(`⚠️ ${dossiersIncomplets.length} Rapport(s) Dioumitrie ne couvrent pas toutes les catégories facturées : ${dossiersIncomplets.join(', ')}`, "info");
    }
    const contenu = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Rapports Dioumitrie - Lot (${dossiers.length} dossiers)</title><style>${STYLE_FORMULAIRE_CHF}</style></head><body>${pages}</body></html>`;
    const win = window.open('', '_blank', 'width=850,height=1100');
    if (!win) { showToast("Impression bloquée par le navigateur. Réessaie en cliquant sur Imprimer — si ça ne marche toujours pas, demande à quelqu'un de vérifier les réglages.", "error"); return; }
    win.document.write(contenu); win.document.close(); win.focus(); setTimeout(() => win.print(), 500);
  };

  const imprimerArchive = (dossier) => {
    const contenu = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Dossier ${echapperHTML(dossier.nomPatient)}</title><style>body{font-family:sans-serif;padding:20px;color:#000;} .entete{position:relative;text-align:center;border-bottom:2px solid #000;padding-bottom:10px;margin-bottom:14px;} .logo-entete{position:absolute;top:0;right:0;width:40px;height:40px;object-fit:contain;} .entete h1{font-size:22px;margin:4px 0;} .entete p{margin:2px 0;font-size:12px;} h1.titre{font-size:18px;margin-top:10px;} table{width:100%;border-collapse:collapse;margin-top:10px;} th,td{border:1px solid #ccc;padding:6px;text-align:left;font-size:12px;} .total{font-weight:bold;font-size:16px;margin-top:10px;} .info-patient{font-size:12px;margin:4px 0;} .meta-fiche{font-size:10px;color:#555;margin-top:4px;}</style></head><body><div class="entete"><img class="logo-entete" src="${LOGO_CHF_BASE64}" alt="Logo CHF"/><h1>CHF</h1><p>Centre Hospitalier de Fontaine</p><p>#13, Fontaine Duvivier, Cité Soleil</p><p>Tél: (509) 3647-0563 / 2226-8900</p><p>${new Date().toLocaleDateString('fr-FR')} ${new Date().toLocaleTimeString('fr-FR', {hour:'2-digit', minute:'2-digit'})}</p></div><h1 class="titre">Dossier patient</h1><p class="info-patient"><strong>Nom :</strong> ${echapperHTML(dossier.nomPatient)} &nbsp;|&nbsp; <strong>N° Dossier :</strong> ${echapperHTML(dossier.numDossier || 'N/R')}</p><p class="info-patient"><strong>Partenaire / Type :</strong> ${dossier.typePatient === 'ONG' ? echapperHTML(dossier.ongPartenaire || 'N/R') : 'Privé'} (${dossier.typePatient === 'ONG' ? 'Partenaire' : 'Privé'})</p><p class="info-patient"><strong>Téléphone :</strong> ${echapperHTML(dossier.telephone || 'N/R')}</p><p class="info-patient"><strong>Date d'ouverture :</strong> ${echapperHTML(dossier.dateHeure)}</p><p><strong>Total :</strong> ${formatPrix(dossier.totalGlobal)}</p><h3>Fiches :</h3>${dossier.fiches?.map(f => `<div style="border:1px solid #ddd;margin:10px 0;padding:10px;"><p><strong>Fiche N°${f.numeroFiche}</strong> - Total : ${formatPrix(f.totalGlobal)}</p><table><thead><tr><th>Catégorie</th><th>Montant</th></tr></thead><tbody>${Object.entries(f.breakdown || {}).map(([key, val]) => { if (val === 0) return ''; const cat = CATEGORIES_LISTE.find(c => c.key === key); return `<tr><td>${echapperHTML(cat ? cat.label : key)}</td><td>${formatPrix(val)}</td></tr>`; }).join('')}</tbody></table><p class="meta-fiche">Mode de paiement : ${echapperHTML((f.modePaiement || 'cash').toUpperCase())} &nbsp;|&nbsp; Encaissé par : ${echapperHTML(f.creePar || 'inconnu')} &nbsp;|&nbsp; ${f.dateCreation ? new Date(f.dateCreation).toLocaleString('fr-FR') : ''}</p></div>`).join('')}<p class="total">Total général : ${formatPrix(dossier.totalGlobal)}</p></body></html>`;
    const win = window.open('', '_blank', 'width=800,height=600');
    if (!win) { showToast("Impression bloquée par le navigateur. Réessaie en cliquant sur Imprimer — si ça ne marche toujours pas, demande à quelqu'un de vérifier les réglages.", "error"); return; }
    win.document.write(contenu); win.document.close(); win.focus(); setTimeout(() => win.print(), 500);
  };

  const peutSupprimer = userRole === 'direction' || userRole === 'administrateur';
  const peutModifier = userRole === 'direction' || userRole === 'administrateur' || userRole === 'comptable';
  const peutExporter = userRole === 'auditeur' || userRole === 'comptable' || userRole === 'direction' || userRole === 'administrateur';
  const peutRouvrir = userRole === 'comptable' || userRole === 'direction' || userRole === 'administrateur';

  // --- Modification du mois d'un lot (facturation) : applique le nouveau mois à TOUS les dossiers du lot ---
  const [lotMoisEdition, setLotMoisEdition] = useState(null); // { numero, valeur } pendant la saisie
  const enregistrerMoisLot = async (lot, nouveauMois) => {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(nouveauMois || '')) { showToast("Choisis un mois valide.", "error"); return; }
    setLotMoisEdition(null);
    if (nouveauMois === lot.moisLot) return;
    const ids = lot.dossiers.map(d => d.id);
    setVerifications(prev => prev.map(v => ids.includes(v.id) ? { ...v, moisLot: nouveauMois } : v));
    enregistrerAudit('lot_mois_modifie', { ongPartenaire: lotOngSelectionne, numeroLot: lot.numero, ancienMois: lot.moisLot || null, nouveauMois, nombreDossiers: ids.length });
    const echecs = [];
    await Promise.all(ids.map(async (id) => {
      try { await chf.updateEpisode(id, toEpisodeApi({ moisLot: nouveauMois })); }
      catch (e) { if (!e.isOfflineQueue) echecs.push(id); }
    }));
    if (echecs.length) showToast(`⚠️ Mois du lot ${lot.numero} changé à l'écran, mais ${echecs.length} dossier(s) n'ont PAS été enregistrés sur le serveur. Réessaie.`, "error");
    else showToast(`✅ Lot ${lot.numero} : mois changé en ${formaterMoisFr(nouveauMois)} (${ids.length} dossier${ids.length > 1 ? 's' : ''})`, "success");
  };
  const rendreMoisLot = (lot, classeSup = '') => {
    if (lotMoisEdition && lotMoisEdition.numero === lot.numero) {
      return (
        <span className={`inline-flex items-center gap-1 ${classeSup}`}>
          <input type="month" value={lotMoisEdition.valeur} onChange={e => setLotMoisEdition({ numero: lot.numero, valeur: e.target.value })} className="border rounded px-1 py-0.5 text-xs font-bold" />
          <button onClick={() => enregistrerMoisLot(lot, lotMoisEdition.valeur)} className="bg-green-600 text-white font-black px-2 py-0.5 rounded">✓</button>
          <button onClick={() => setLotMoisEdition(null)} className="bg-gray-200 text-gray-600 font-black px-2 py-0.5 rounded">✕</button>
        </span>
      );
    }
    return (
      <span className={`inline-flex items-center gap-1 ${classeSup}`}>
        {lot.moisLot
          ? <span className="bg-blue-100 text-blue-800 font-black px-2 py-0.5 rounded-full">{formaterMoisFr(lot.moisLot)}</span>
          : <span className="bg-gray-200 text-gray-500 font-bold px-2 py-0.5 rounded-full" title="Aucun mois assigné à ce lot">Mois non défini</span>}
        {peutModifier && <button onClick={() => setLotMoisEdition({ numero: lot.numero, valeur: lot.moisLot || moisLotChoisi })} title="Modifier le mois de ce lot" className="text-gray-500 hover:text-blue-700 font-bold normal-case">✏️</button>}
      </span>
    );
  };
  const rouvrirDossierSuspendu = (dossier) => { if (!confirm(`Rouvrir le dossier de ${dossier.nomPatient} ?${dossier.noteSuspension ? `\n\n📝 Note laissée à la suspension :\n${dossier.noteSuspension}` : ''}`)) return; onChargerPourModif(dossier); showToast(`Dossier de ${dossier.nomPatient} rouvert`, "success"); };

  const validerFichesProblematiques = async (dossier) => {
    const fichesConcernees = (dossier.fiches || []).filter(f => f.probleme);
    if (fichesConcernees.length === 0) return;
    const fichesNettoyees = (dossier.fiches || []).map(f => f.probleme ? { ...f, probleme: false, noteProbleme: '' } : f);
    setVerifications(prev => prev.map(v => v.id === dossier.id ? { ...v, fiches: fichesNettoyees } : v));
    try {
      await chf.updateEpisode(dossier.id, toEpisodeApi({ fiches: fichesNettoyees }));
      showToast(`Marquage retiré pour ${dossier.nomPatient}`, "success");
    } catch (error) {
      if (error.isOfflineQueue) showToast("📴 Changement enregistré hors ligne", "info");
      else showToast("Erreur: " + error.message, "error");
    }
  };

  // Marquage manuel "dossier prêt" dans la vue Lot — juste une case à cocher pour le suivi visuel,
  // n'affecte rien d'autre (facturation, statut du dossier...).
  const toggleDossierComplet = async (dossier) => {
    const nouveauStatut = !dossier.dossierComplet;
    setVerifications(prev => prev.map(v => v.id === dossier.id ? { ...v, dossierComplet: nouveauStatut } : v));
    try {
      await chf.updateEpisode(dossier.id, toEpisodeApi({ dossierComplet: nouveauStatut }));
      showToast(nouveauStatut ? `✅ Dossier de ${dossier.nomPatient} marqué complet` : `Dossier de ${dossier.nomPatient} démarqué`, "success");
    } catch (error) {
      if (error.isOfflineQueue) showToast("📴 Changement enregistré hors ligne", "info");
      else showToast("Erreur: " + error.message, "error");
    }
  };

  return (
    <div className="space-y-4 text-xs">
      <div className="bg-white p-3 rounded-xl border shadow-sm grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3">
        <div className="flex flex-col gap-1"><label className="text-[10px] font-bold text-gray-400 uppercase">Type</label><select value={filtreType} onChange={e => setFiltreType(e.target.value)} className="border rounded-lg p-1.5 bg-white outline-none"><option value="">Tous</option><option value="ONG">🏥 Partenaire</option><option value="PRIVE">💳 Privé</option></select></div>
        <div className="flex flex-col gap-1"><label className="text-[10px] font-bold text-gray-400 uppercase">Partenaire</label><select value={filtreOng} onChange={e => setFiltreOng(e.target.value)} className="border rounded-lg p-1.5 bg-white outline-none" disabled={filtreType === "PRIVE"}><option value="">Tous</option>{listeOng.map(o => <option key={o} value={o}>{o}</option>)}</select></div>
        <div className="flex flex-col gap-1"><label className="text-[10px] font-bold text-gray-400 uppercase">Nom</label><input type="text" value={rechercheNomPatient} onChange={e => setRechercheNomPatient(e.target.value)} placeholder="Nom..." className="border rounded-lg p-1.5 outline-none" /></div>
        <div className="flex flex-col gap-1"><label className="text-[10px] font-bold text-gray-400 uppercase">Date début</label><input type="date" value={filtreDateDebut} onChange={e => setFiltreDateDebut(e.target.value)} className="border rounded-lg p-1.5 bg-white outline-none" /></div>
        <div className="flex flex-col gap-1"><label className="text-[10px] font-bold text-gray-400 uppercase">Date fin</label><input type="date" value={filtreDateFin} onChange={e => setFiltreDateFin(e.target.value)} className="border rounded-lg p-1.5 bg-white outline-none" /></div>
        <div className="flex flex-col gap-1"><label className="text-[10px] font-bold text-gray-400 uppercase">Catégorie</label><select value={filtreCategorie} onChange={e => setFiltreCategorie(e.target.value)} className="border rounded-lg p-1.5 bg-white outline-none"><option value="">Toutes</option>{CATEGORIES_LISTE.map(c => <option key={c.key} value={c.key}>{c.label}</option>)}</select></div>
        <div className="flex flex-col gap-1"><label className="text-[10px] font-bold text-gray-400 uppercase">Statut</label><select value={filtreStatut} onChange={e => setFiltreStatut(e.target.value)} className="border rounded-lg p-1.5 bg-white outline-none"><option value="">Tous</option><option value="actif">Actif</option><option value="suspendu">Suspendu</option><option value="reporte">Reporté</option><option value="archived">Archivé</option></select></div>
      </div>
      <div className="flex justify-end"><button onClick={()=>{setFiltreType("");setFiltreOng("");setRechercheNomPatient("");setFiltreDateDebut("");setFiltreDateFin("");setFiltreCategorie("");setFiltreStatut("");}} className="bg-gray-200 text-gray-700 px-3 py-1 rounded text-xs font-bold">Réinitialiser</button></div>

      <div className="flex gap-2 border-b">
        <button onClick={() => setSousOngletArchives("dossiers")} className={`px-4 py-2 text-xs font-bold rounded-t-lg ${sousOngletArchives === "dossiers" ? "bg-[#1E2A24] text-white" : "bg-gray-100 text-gray-500"}`}>📁 Dossiers</button>
        {peutExporter && <button onClick={() => setSousOngletArchives("lots")} className={`px-4 py-2 text-xs font-bold rounded-t-lg ${sousOngletArchives === "lots" ? "bg-[#1E2A24] text-white" : "bg-gray-100 text-gray-500"}`}>📦 Lots & Facturation</button>}
      </div>

      {sousOngletArchives === "lots" && peutExporter && (
        <div className="bg-white p-4 rounded-xl border border-purple-300 shadow-sm space-y-3">
          <div className="flex flex-col gap-1"><label className="text-[10px] font-bold text-gray-400 uppercase">Partenaire</label>
            <select value={lotOngSelectionne} onChange={e => { setLotOngSelectionne(e.target.value); setLotFocusedNumero(null); }} className="border rounded-lg p-1.5 text-xs bg-white font-bold outline-none max-w-xs"><option value="">-- Sélectionner --</option>{listeOng.map(o => <option key={o} value={o}>{o}</option>)}</select>
          </div>

          {lotOngSelectionne && !lotFocused && (
            <>
              {dossiersOrphelinsVerrouilles.length > 0 && (
                <div className="flex items-center justify-between gap-2 bg-amber-50 border border-amber-300 rounded-lg p-3">
                  <span className="text-amber-800 font-bold">⚠️ {dossiersOrphelinsVerrouilles.length} dossier(s) déjà envoyés à {lotOngSelectionne} avant la mise en place des lots — {formatPrixEtGdes(dossiersOrphelinsVerrouilles.reduce((s,v)=>s+(v.totalGlobal||0),0))}</span>
                  <button onClick={() => rattacherOrphelinsAUnLot(lotOngSelectionne)} className="bg-amber-600 text-white font-bold px-2 py-1.5 rounded text-[10px] whitespace-nowrap">Rattacher au prochain lot</button>
                </div>
              )}
              {modalDoublonsOuvert && (
                <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-3" onClick={() => setModalDoublonsOuvert(false)}>
                  <div className="bg-white rounded-xl shadow-xl w-full max-w-2xl max-h-[88vh] flex flex-col" onClick={e => e.stopPropagation()}>
                    <div className="p-3 border-b">
                      <p className="font-black text-sm text-gray-800">⚠️ Même personne en deux dossiers ? — avant de générer le lot</p>
                      <p className="text-[10px] text-gray-500">Une fois le lot généré, ces dossiers sont verrouillés. Fusionne ceux qui sont la même personne : les fiches de l'un passent dans l'autre, qui garde son nom.</p>
                    </div>
                    <div className="overflow-y-auto p-2 space-y-2">
                      {doublonsProbables.length === 0 && <p className="text-center text-emerald-700 font-bold text-xs py-4">✅ Plus aucun nom proche à vérifier.</p>}
                      {doublonsProbables.map(rendrePaireDoublon)}
                    </div>
                    <div className="p-3 border-t flex justify-end gap-2">
                      <button onClick={() => setModalDoublonsOuvert(false)} className="border text-xs font-bold px-3 py-1.5 rounded-lg">Annuler</button>
                      <button onClick={() => { setModalDoublonsOuvert(false); confirmerGenerationLot(lotOngSelectionne); }} className="bg-purple-700 text-white text-xs font-bold px-3 py-1.5 rounded-lg">{doublonsProbables.length > 0 ? 'Continuer sans fusionner' : 'Continuer'} → générer le lot</button>
                    </div>
                  </div>
                </div>
              )}
              {doublonsProbables.length > 0 && (
                <div className="bg-amber-50 border border-amber-200 rounded-lg p-2 text-[11px] space-y-1.5">
                  <p className="font-bold text-amber-900">⚠️ {doublonsProbables.length} nom{doublonsProbables.length > 1 ? 's' : ''} proche{doublonsProbables.length > 1 ? 's' : ''} parmi les dossiers sans lot — peut-être la même personne enregistrée en deux dossiers (ex. labo d'un côté, sono de l'autre). Fusionne ici, sans ouvrir les dossiers :</p>
                  {doublonsProbables.map(rendrePaireDoublon)}
                </div>
              )}
              <div className="flex flex-wrap gap-4 items-center bg-gray-50 p-3 rounded-lg border border-dashed">
                <span className="font-bold text-gray-700">🆕 {dossiersEnAttenteDeLot.length} dossier(s) en attente — {formatPrixEtGdes(dossiersEnAttenteDeLot.reduce((s,v)=>s+(v.totalGlobal||0),0))}</span>
                {RABAIS_CONTRACTUEL_PAR_ONG[lotOngSelectionne] ? (
                  <span className="flex items-center gap-1 font-bold text-purple-900" title={`Rabais de ${RABAIS_CONTRACTUEL_PAR_ONG[lotOngSelectionne]}% fixé au contrat avec ${lotOngSelectionne} — toujours appliqué`}>🔒 Rabais {RABAIS_CONTRACTUEL_PAR_ONG[lotOngSelectionne]}% (contractuel)</span>
                ) : (
                  <label className="flex items-center gap-1 font-bold text-purple-900 cursor-pointer"><input type="checkbox" checked={appliqueRabais10} onChange={e=>setAppliqueRabais10(e.target.checked)} className="rounded" /> Rabais 10%</label>
                )}
                <div className="flex items-center gap-1"><span className="font-semibold text-gray-500">Dons:</span><input type="number" min="0" value={montantDonIntrants} onChange={e=>setMontantDonIntrants(e.target.value)} placeholder="0" className="border rounded p-1 w-24 font-mono font-bold text-right text-red-700 outline-none" /></div>
                <div className="flex items-center gap-1"><span className="font-semibold text-gray-500">Mois du lot:</span><input type="month" value={moisLotChoisi} onChange={e=>setMoisLotChoisi(e.target.value)} className="border rounded p-1 font-mono font-bold outline-none" /></div>
                <button onClick={() => genererProchainLot(lotOngSelectionne)} className="bg-purple-700 text-white font-bold px-3 py-1.5 rounded flex items-center gap-1 shadow disabled:opacity-30"><Download size={13}/> Générer le prochain lot</button>
              </div>

              <h3 className="font-black text-gray-700 text-xs uppercase border-b pb-1">Lots déjà envoyés</h3>
              {lotsDuPartenaire.length === 0 && <p className="text-gray-400 text-center py-3">Aucun lot envoyé pour ce partenaire encore.</p>}
              <div className="divide-y">
                {lotsDuPartenaire.map(lot => (
                  <div key={lot.numero} className="flex justify-between items-center py-2 text-xs">
                    <span className="font-bold text-gray-700 flex items-center flex-wrap gap-1">Lot {lot.numero} {rendreMoisLot(lot)} — {lot.dossiers.length} dossier(s) — {formatPrixEtGdes(lot.total)}{RABAIS_CONTRACTUEL_PAR_ONG[lotOngSelectionne] && <span className="text-purple-700" title={`Rabais de ${RABAIS_CONTRACTUEL_PAR_ONG[lotOngSelectionne]}% fixé au contrat — toujours appliqué`}>🔒 {RABAIS_CONTRACTUEL_PAR_ONG[lotOngSelectionne]}% → {formatPrix(lot.total * (1 - RABAIS_CONTRACTUEL_PAR_ONG[lotOngSelectionne] / 100))}</span>}{lot.verrouille && <span className="text-red-700" title="Lot approuvé et verrouillé">🔒</span>}</span>
                    <div className="flex gap-2">
                      <button onClick={() => setLotFocusedNumero(lot.numero)} className="text-blue-600 font-bold underline">Voir</button>
                      <button onClick={() => reimprimerLot(lotOngSelectionne, lot.numero)} className="text-purple-700 font-bold underline">🔄 Réimprimer</button>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}

          {lotFocused && (
            <div className="space-y-2">
              <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-2 border-b pb-1">
                <h3 className="font-black text-gray-700 text-xs uppercase">📦 Lot {lotFocused.numero} — {lotOngSelectionne} {rendreMoisLot(lotFocused, 'ml-1')} — {lotFocused.dossiers.length} dossier{lotFocused.dossiers.length > 1 ? 's' : ''} — {formatPrixEtGdes(lotFocused.total)}{RABAIS_CONTRACTUEL_PAR_ONG[lotOngSelectionne] ? (
                  <span className="ml-1 text-purple-700" title={`Rabais de ${RABAIS_CONTRACTUEL_PAR_ONG[lotOngSelectionne]}% fixé au contrat — toujours appliqué`}>🔒 {RABAIS_CONTRACTUEL_PAR_ONG[lotOngSelectionne]}% → {formatPrixEtGdes(lotFocused.total * (1 - RABAIS_CONTRACTUEL_PAR_ONG[lotOngSelectionne] / 100))}</span>
                ) : (appliqueRabais10 && <span className="ml-1 text-purple-700" title="Rabais 10% coché ci-dessous">Rabais 10% → {formatPrixEtGdes(lotFocused.total * 0.9)}</span>)}{lotFocused.verrouille && <span className="ml-1 text-red-700" title="Lot approuvé et verrouillé — aucun nouveau dossier ne peut y être ajouté">🔒 Verrouillé</span>}</h3>
                <div className="flex flex-wrap gap-2 items-center">
                  <button onClick={() => toggleVerrouLot(lotFocused.numero, lotOngSelectionne, !lotFocused.verrouille)} className={`${lotFocused.verrouille ? 'bg-red-700' : 'bg-gray-500'} text-white font-bold px-2 py-1 rounded text-[10px] flex items-center gap-1`} title={lotFocused.verrouille ? "Déverrouiller ce lot (permet à nouveau d'y ajouter un dossier)" : "Verrouiller ce lot une fois approuvé par le partenaire — empêche d'y ajouter un nouveau dossier"}>{lotFocused.verrouille ? '🔒 Verrouillé' : '🔓 Verrouiller'}</button>
                  <button onClick={() => reimprimerLot(lotOngSelectionne, lotFocused.numero)} className="bg-purple-700 text-white font-bold px-2 py-1 rounded text-[10px] flex items-center gap-1"><Download size={12}/> Réimprimer ce lot</button>
                  <button onClick={() => imprimerFormulaireCHFPourLot(lotFocused.dossiers)} className="bg-indigo-700 text-white font-bold px-2 py-1 rounded text-[10px] flex items-center gap-1" title="Imprime le Rapport Dioumitrie de chaque dossier de ce lot, un par page"><Printer size={12}/> Rapports Dioumitrie du lot</button>
                  <button onClick={() => imprimerTousLesRecusDuLot(lotFocused.dossiers)} className="bg-gray-700 text-white font-bold px-2 py-1 rounded text-[10px] flex items-center gap-1" title="Imprime le reçu de chaque fiche de chaque dossier de ce lot, un par page"><Printer size={12}/> Reçus du lot</button>
                  <button onClick={() => setLotFocusedNumero(null)}><X size={14}/></button>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-3 bg-indigo-50 border border-indigo-200 rounded-lg p-2 text-xs">
                <span className="font-bold text-indigo-800">🔎 À vérifier avant soumission (clique pour voir qui) :</span>
                {[["cesarienne", "Césarienne"], ["accouchement", "Accouchement"], ["chirurgie", "Chirurgie"]].map(([cle, label]) => (
                  <button key={cle} onClick={() => setFiltreCategorieLot(f => f === cle ? "" : cle)} className={`font-mono font-bold px-2 py-0.5 rounded ${filtreCategorieLot === cle ? 'bg-indigo-700 text-white' : 'text-indigo-900 hover:bg-indigo-100'}`}>{label} : {compteursLotFocused[cle]}</button>
                ))}
                {filtreCategorieLot && <button onClick={() => setFiltreCategorieLot("")} className="text-indigo-500 underline">Réinitialiser</button>}
                <div className="flex-1 min-w-[180px] flex items-center gap-1 ml-auto">
                  <input type="text" value={rechercheLot} onChange={e => setRechercheLot(e.target.value)} placeholder="🔍 Chercher un patient dans ce lot..." className="border rounded p-1 flex-1 outline-none text-xs" />
                  {rechercheLot && <button onClick={() => setRechercheLot("")} className="text-gray-400 hover:text-gray-600"><X size={12}/></button>}
                </div>
              </div>
              {(filtreCategorieLot || rechercheLot.trim()) && (
                <p className="text-[10px] text-gray-500">{dossiersLotAffiches.length} / {lotFocused.dossiers.length} dossier{lotFocused.dossiers.length > 1 ? 's' : ''} affiché{dossiersLotAffiches.length > 1 ? 's' : ''}</p>
              )}
              <div className="flex flex-wrap items-center gap-4 bg-amber-50 border border-amber-200 rounded-lg p-2 text-xs">
                <span className="font-bold text-amber-800">💡 Oublié à la génération ? Coche/renseigne puis réimprime ce lot pour l'appliquer :</span>
                {RABAIS_CONTRACTUEL_PAR_ONG[lotOngSelectionne] ? (
                  <span className="flex items-center gap-1 font-bold text-purple-900" title={`Rabais de ${RABAIS_CONTRACTUEL_PAR_ONG[lotOngSelectionne]}% fixé au contrat avec ${lotOngSelectionne} — toujours appliqué`}>🔒 Rabais {RABAIS_CONTRACTUEL_PAR_ONG[lotOngSelectionne]}% (contractuel)</span>
                ) : (
                  <label className="flex items-center gap-1 font-bold text-purple-900 cursor-pointer"><input type="checkbox" checked={appliqueRabais10} onChange={e=>setAppliqueRabais10(e.target.checked)} className="rounded" /> Rabais 10%</label>
                )}
                <div className="flex items-center gap-1"><span className="font-semibold text-gray-500">Dons:</span><input type="number" min="0" value={montantDonIntrants} onChange={e=>setMontantDonIntrants(e.target.value)} placeholder="0" className="border rounded p-1 w-24 font-mono font-bold text-right text-red-700 outline-none" /></div>
              </div>
              {dossiersEnAttenteDeLot.length > 0 && (
                lotFocused.verrouille ? (
                  <p className="text-[10px] text-red-700 bg-red-50 border border-red-200 rounded-lg p-2">🔒 Ce lot est verrouillé (déjà approuvé) — déverrouille-le d'abord pour pouvoir y ajouter un dossier.</p>
                ) : (
                  <div className="flex items-center gap-2 bg-gray-50 border border-dashed rounded-lg p-2">
                    <select value={dossierAAjouterAuLot} onChange={e => setDossierAAjouterAuLot(e.target.value)} className="border rounded p-1.5 text-xs bg-white flex-1 outline-none"><option value="">-- Ajouter un dossier libre à ce lot --</option>{dossiersEnAttenteDeLot.map(v => <option key={v.id} value={v.id}>{idsDoublonsProbables.has(v.id) ? '⚠️ ' : ''}{v.nomPatient} — {formatPrix(v.totalGlobal||0)}</option>)}</select>
                    <button onClick={() => { if (dossierAAjouterAuLot) { ajouterDossierAuLot(dossierAAjouterAuLot, lotFocused.numero, lotOngSelectionne); setDossierAAjouterAuLot(""); } }} disabled={!dossierAAjouterAuLot} className="bg-emerald-700 text-white font-bold px-2 py-1.5 rounded text-[10px] disabled:opacity-30 whitespace-nowrap">➕ Ajouter</button>
                  </div>
                )
              )}
              <div className="divide-y max-h-[640px] overflow-y-auto">
                {dossiersLotAffiches.length === 0 && <p className="text-gray-400 text-center py-3">Aucun dossier ne correspond à ce filtre/recherche.</p>}
                {dossiersLotAffiches.map(v => (
                  <div key={v.id} className="flex justify-between items-start py-2 text-xs font-mono gap-2">
                    <div className="flex-1 min-w-0">
                      <span className="inline-flex items-center justify-center h-5 px-1.5 mr-2 bg-gray-700 text-white rounded text-[10px] font-bold whitespace-nowrap" title="Position dans ce lot — correspond à la ligne dans l'Excel envoyé au partenaire">N-{ordinalParDossierLot[v.id]}</span>
                      <span className="inline-block sm:w-20 mr-2 sm:mr-2 text-gray-400 font-bold" title="N° Dossier">{v.numDossier ? `N°${v.numDossier}` : ''}</span>
                      <span className={`inline-block sm:w-16 mr-2 sm:mr-3 ${v.dateEntreePourTri && v.dateEntreePourTri !== '9999-12-31' ? 'text-gray-500' : 'text-red-500'}`}>{v.dateEntreePourTri && v.dateEntreePourTri !== '9999-12-31' ? v.dateEntreePourTri.split('-').reverse().join('/') : 'sans exeat'}</span>
                      <span className="inline-block sm:w-24 mr-2 sm:mr-3 text-gray-500 whitespace-nowrap" title="Date de sortie">→ {resumeSejourFiches(v.fiches).sortie}</span>
                      {v.nomPatient}{' '}
                      <button onClick={() => toggleDossierComplet(v)} title={v.dossierComplet ? "Dossier marqué complet — cliquer pour annuler" : "Marquer ce dossier comme complet"} className={`inline-flex items-center justify-center w-4 h-4 rounded-full border align-middle mr-1 ${v.dossierComplet ? 'bg-emerald-500 border-emerald-600 text-white' : 'bg-white border-gray-300 text-gray-300 hover:border-emerald-400 hover:text-emerald-400'}`}>
                        <Check size={10}/>
                      </button>
                      {v.jumeauxProbables && (() => {
                        const nb = v.nomsBebesRattaches.length;
                        const { emoji, mot } = libelleNaissanceMultiple(nb);
                        const liste = v.nomsBebesRattaches.join(', ');
                        if (v.accouchementGemellaireFacture) {
                          return <span title={`Bébés rattachés (${nb}) : ${liste}${nb > 2 ? " — le catalogue n'a que l'accouchement gémellaire : vérifie que la facturation convient pour " + nb + " bébés" : ''}`} className="bg-emerald-50 text-emerald-700 border border-emerald-100 text-[9px] font-bold px-1.5 py-0.5 rounded mr-1">{nb === 2 ? `${emoji} Accouchement gémellaire ✓` : `${emoji} ${mot} — accouchement gémellaire facturé ✓`}</span>;
                        }
                        if (v.cesarienneFacturee) {
                          return <span title={`Bébés rattachés (${nb}) : ${liste} — le catalogue n'a pas de tarif césarienne gémellaire, la césarienne reste facturée seule`} className="bg-gray-100 text-gray-600 border border-gray-200 text-[9px] font-bold px-1.5 py-0.5 rounded mr-1">{emoji} {mot} — césarienne</span>;
                        }
                        return <span title={`Cette mère a ${nb} dossiers bébé (${liste}) : vérifie si l'accouchement doit être facturé en gémellaire plutôt qu'en physiologique`} className="bg-amber-100 text-amber-700 text-[9px] font-bold px-1.5 py-0.5 rounded mr-1">{nb === 2 ? `${emoji} Accouchement gémellaire possible` : `${emoji} ${mot} : vérifie l'accouchement`}</span>;
                      })()}
                      {v.estBebeAvecMere && <span title={`Rattaché au dossier de ${v.nomMereTrouvee} — pas besoin d'ouvrir de fiche Admission/Consultation pour ce bébé, il est déjà couvert par celle de sa mère`} className="bg-emerald-50 text-emerald-700 border border-emerald-100 text-[9px] font-bold px-1.5 py-0.5 rounded mr-1">👩 Mère : {v.nomMereTrouvee}</span>}
                      {v.estBebeAvecMere && (v.mereMemeLot
                        ? <span title="Le dossier de la mère est dans le même lot que ce bébé" className="bg-emerald-100 text-emerald-800 text-[9px] font-black px-1.5 py-0.5 rounded mr-1">✅ Mère dans le même lot</span>
                        : v.mereNumeroLot != null
                          ? <span title={`Le dossier de la mère est dans le lot ${v.mereNumeroLot}${v.mereOngAutre ? ` de ${v.mereOngAutre}` : ''}, pas dans celui-ci`} className="bg-indigo-100 text-indigo-800 text-[9px] font-black px-1.5 py-0.5 rounded mr-1">📦 Mère dans le lot {v.mereNumeroLot}{v.mereOngAutre ? ` (${v.mereOngAutre})` : ''}{(v.numeroLot == null || (!v.mereOngAutre && v.mereNumeroLot < v.numeroLot)) ? ' — lot passé' : ''}</span>
                          : null)}
                      {v.estBebeSansMere && <span title="Aucun dossier de mère retrouvé dans tout l'historique — vérifie s'il faut ouvrir une fiche d'urgence pour ce bébé" className="bg-red-100 text-red-700 text-[9px] font-bold px-1.5 py-0.5 rounded mr-1">🚨 Sans mère</span>}
                      {v.sansExeat && <span title="Aucun séjour (exeat) sur ce dossier — vérifie s'il a été oublié" className="bg-red-100 text-red-700 text-[9px] font-bold px-1.5 py-0.5 rounded mr-1">🚨 Sans exeat</span>}
                      {v.orthographeIncoherente && <span title="Le nom de la mère tapé dans ce dossier bébé ne correspond pas exactement à l'orthographe du dossier de la mère (accents, espaces...) — harmonise les deux avant l'envoi du lot" className="bg-amber-100 text-amber-700 text-[9px] font-bold px-1.5 py-0.5 rounded mr-1">✏️ Orthographe mère/bébé</span>}
                      {v.cesarienneSansSono && <span title="Césarienne ou accouchement facturé, mais aucune sonographie sur ce dossier — vérifie si elle a été oubliée" className="bg-amber-100 text-amber-700 text-[9px] font-bold px-1.5 py-0.5 rounded mr-1">⚠️ Sono manquante</span>}
                      {v.sansAdmission && <span title="Aucune Admission / Consultation facturée sur ce dossier — vérifie si elle a été oubliée" className="bg-orange-100 text-orange-700 text-[9px] font-bold px-1.5 py-0.5 rounded mr-1">⚠️ Admission manquante</span>}
                      {v.medicamentsSortieManquants && <span title="Séjour sans au moins 2 médicaments de sortie (Ferfolat, Globugen, Tothema, Amox..., Vit C, Paracétamol) dans la fiche du séjour ou une fiche adjacente — vérifie si les médicaments de sortie ont été oubliés" className="bg-amber-100 text-amber-700 text-[9px] font-bold px-1.5 py-0.5 rounded mr-1">💊 Médicaments sortie manquants</span>}
                      {v.chirurgieSansConsultation && <span title="Chirurgie facturée mais aucune « Consultation Chirurgie » sur ce dossier — pense à l'ajouter dans la fiche" className="bg-amber-100 text-amber-700 text-[9px] font-bold px-1.5 py-0.5 rounded mr-1">🩺 Ajouter consultation chirurgie</span>}
                      {v.oxytocineSansAccouchement && <span title="Oxytocine facturée mais aucun accouchement ni césarienne sur ce dossier — vérifie si l'accouchement/la césarienne a été oublié(e) dans la fiche" className="bg-amber-100 text-amber-700 text-[9px] font-bold px-1.5 py-0.5 rounded mr-1">💊 Oxytocine sans accouchement</span>}
                      <span title="Nombre de fiches dans ce dossier — pour vérifier qu'aucune fiche papier n'a été oubliée" className="inline-flex items-center justify-center h-4 px-1 mr-1 bg-blue-50 text-blue-700 border border-blue-100 rounded text-[10px] font-bold align-middle">{(v.fiches||[]).length} fiche{(v.fiches||[]).length > 1 ? 's' : ''}</span>
                      <span className="text-gray-400">— {formatPrixEtGdes(v.totalGlobal||0)}</span>
                      <div className="flex flex-wrap gap-1 mt-1 pl-2 sm:pl-40">
                        {ventilationDossier(v).map(x => (
                          <span key={x.label} className="bg-indigo-50 text-indigo-700 border border-indigo-100 rounded px-1.5 py-0.5 text-[10px] whitespace-nowrap">{x.label}: {formatPrix(x.montant)}{x.key === 'hospit' && typesLitDossier(v) ? ` (${typesLitDossier(v)})` : ''}</span>
                        ))}
                      </div>
                    </div>
                    <div className="flex gap-1">
                      <button onClick={() => imprimerTousLesRecusDuLot([v])} className="text-gray-600 p-1 bg-gray-50 rounded" title="Imprimer les reçus de ce patient"><Printer size={13}/></button>
                      {peutModifier && <button onClick={() => { if ((v.status||'archived')==='archived' && !confirm(`Ce dossier est déjà archivé (Lot ${lotFocused.numero}). Le modifier corrigera ce dossier existant — pense à réimprimer le lot ensuite.\n\nContinuer ?`)) return; onChargerPourModif(v, { ongPartenaire: lotOngSelectionne, numeroLot: lotFocused.numero }); }} className="text-amber-700 p-1 bg-amber-50 rounded" title="Modifier / corriger"><Pencil size={13}/></button>}
                      {peutModifier && <button onClick={() => retirerDossierDuLot(v)} className="text-red-600 p-1 bg-red-50 rounded" title="Retirer du lot">➖</button>}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {sousOngletArchives === "dossiers" && (
      <div className="bg-white p-4 rounded-xl border shadow-sm space-y-2">
        <h2 className="text-xs font-black text-gray-700 uppercase border-b pb-1">📁 Dossiers ({dossiersFiltres.length}{dossiersFiltres.length > nombreAffiche ? ` — ${nombreAffiche} affichés` : ''})</h2>
        <div className="overflow-x-auto max-h-96 overflow-y-auto">
          <table className="w-full text-left">
            <thead className="sticky top-0 bg-white shadow-sm"><tr className="bg-gray-100 text-[10px] text-gray-500 uppercase border-b font-mono"><th className="p-2">Date</th><th className="p-2">Lot</th><th className="p-2">Patient</th><th className="p-2">Type</th><th className="p-2">Partenaire</th><th className="p-2 text-center">Vol.</th><th className="p-2 text-right">Total</th><th className="p-2 text-center">Statut</th><th className="p-2 text-center">Actions</th></tr></thead>
            <tbody className="divide-y divide-gray-100 font-mono text-[11px]">
              {dossiersFiltres.slice(0, nombreAffiche).map(v => {
                const statut = v.status || 'archived';
                const isSuspendu = statut === 'suspendu';
                const isReporte = statut === 'reporte';
                // Filet de sécurité : si totalGlobal est absent/invalide côté données,
                // on recalcule à partir des fiches plutôt que d'afficher 0 silencieusement.
                const totalFiable = Number.isFinite(v.totalGlobal) && v.totalGlobal > 0
                  ? v.totalGlobal
                  : (v.fiches || []).reduce((s, f) => s + (Number(f.totalGlobal) || 0), 0);
                return (
                  <tr key={v.id} className={isSuspendu ? 'bg-amber-50/60 border-l-4 border-amber-400' : isReporte ? 'bg-indigo-50/60 border-l-4 border-indigo-400' : (v.contientErreurs?'bg-red-50/40 border-l-4 border-red-500':'hover:bg-gray-50/50')}>
                    <td className="p-2 text-gray-500">{v.dateHeure}</td>
                    <td className="p-2 text-gray-500 whitespace-nowrap">
                      {v.numeroLot != null &&
                        <span title={v.moisLot ? formaterMoisFr(v.moisLot) : ''}>Lot {v.numeroLot}{v.moisLot ? ` (${formaterMoisFr(v.moisLot)})` : ''}</span>}
                    </td>
                    <td className="p-2 font-bold font-sans flex items-center gap-1">
                      {v.verrouilleFacture && <span>🔒</span>}
                      {v.noteSuspension && <span title={`📝 Note : ${v.noteSuspension}`} className="cursor-help">📝</span>}
                      {(() => { const fp = (v.fiches||[]).filter(f=>f.probleme); if (fp.length === 0) return null;
                        if (ficheAValider === v.id) return (
                          <span className="flex items-center gap-0.5">
                            <button onClick={() => { validerFichesProblematiques(v); setFicheAValider(null); }} className="bg-green-700 text-white p-0.5 rounded" title="Problème réglé — retirer le marquage"><Check size={11}/></button>
                            <button onClick={() => setFicheAValider(null)} className="border p-0.5 rounded" title="Pas encore réglé — garder le marquage"><X size={11}/></button>
                          </span>
                        );
                        return (
                          <span
                            title={`❓ ${fp.map(f=>`Fiche N°${f.numeroFiche}${f.noteProbleme?' — '+f.noteProbleme:''}`).join(' | ')}${peutModifier ? ' — clique pour valider' : ''}`}
                            className={peutModifier ? "cursor-pointer" : "cursor-help"}
                            onClick={peutModifier ? () => setFicheAValider(v.id) : undefined}
                          >❓</span>
                        );
                      })()}
                      {v.nomPatient}
                    </td>
                    <td className="p-2 text-center">{(v.typePatient||'ONG') === 'ONG' ? '🏥 Partenaire' : '💳 Privé'}</td>
                    <td className="p-2 text-purple-800 font-bold">{v.ongPartenaire}</td>
                    <td className="p-2 text-center text-gray-600">{(v.fiches||[]).length}</td>
                    <td className="p-2 text-right font-bold text-emerald-800" title={v.totalGlobal !== totalFiable ? "Recalculé à partir des fiches — la valeur stockée était absente ou à zéro" : ""}>{formatPrix(totalFiable)}{v.totalGlobal !== totalFiable && <span className="text-amber-500"> ⚠️</span>}</td>
                    <td className="p-2 text-center">{statut === 'suspendu' ? <span className="text-amber-600 font-bold flex items-center gap-1"><Clock size={12}/> Suspendu</span> : statut === 'reporte' ? <span className="text-indigo-600 font-bold flex items-center gap-1" title={v.moisReport ? `Reporté à ${v.moisReport}` : ''}>📅 Reporté{v.moisReport ? ` (${v.moisReport})` : ''}</span> : statut === 'actif' ? <span className="text-blue-600">Actif</span> : <span className="text-gray-400">Archivé</span>}</td>
                    <td className="p-2 flex justify-center gap-1 flex-wrap">
                      <button onClick={()=>setFocusedVerif(v)} className="text-blue-600 p-1 bg-blue-50 rounded" title="Voir"><Eye size={13}/></button>
                      {peutModifier && <button onClick={()=>{
                        const statut = v.status || 'archived';
                        if (statut === 'archived' && !confirm(`Ce dossier est déjà archivé. Le modifier corrigera CE dossier existant (pas une nouvelle visite).\n\nPour une nouvelle visite de ${v.nomPatient}, utilise plutôt "Rechercher un patient existant" dans l'onglet Calcul Facture.\n\nContinuer quand même pour corriger ce dossier ?`)) return;
                        onChargerPourModif(v);
                      }} className="text-amber-700 p-1 bg-amber-50 rounded" title="Modifier / corriger"><Pencil size={13}/></button>}
                      {peutSupprimer && <button onClick={()=>onSupprimer(v.id)} disabled={v.verrouilleFacture} className="text-gray-300 hover:text-red-600 p-1 disabled:opacity-20"><Trash2 size={13}/></button>}
                      <button onClick={()=>imprimerArchive(v)} className="text-gray-600 p-1 bg-gray-50 rounded" title="Imprimer"><Printer size={13}/></button>
                      <button onClick={()=>imprimerFormulaireCHF(v)} className="text-indigo-700 p-1 bg-indigo-50 rounded" title="Imprimer le Rapport Dioumitrie"><Printer size={13}/></button>
                      {isSuspendu && peutRouvrir && <button onClick={()=>rouvrirDossierSuspendu(v)} className="text-emerald-600 p-1 bg-emerald-50 rounded" title="Rouvrir"><FolderOpen size={13}/></button>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {dossiersFiltres.length > nombreAffiche && (
          <div className="flex justify-center pt-2">
            <button onClick={()=>setNombreAffiche(n => n + 100)} className="bg-gray-100 hover:bg-gray-200 text-gray-700 px-4 py-1.5 rounded-lg text-xs font-bold">
              Charger plus ({dossiersFiltres.length - nombreAffiche} restants)
            </button>
          </div>
        )}
      </div>
      )}

      {focusedVerif && (
        <div className="bg-white p-4 rounded-xl border border-blue-200 shadow-md space-y-4">
          <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-2 border-b pb-1"><h3 className="font-bold text-blue-900 text-xs uppercase">🔍 {focusedVerif.nomPatient}</h3><div className="flex flex-wrap gap-2 items-center"><button onClick={() => imprimerArchive(focusedVerif)} className="bg-gray-700 text-white px-2 py-1 rounded text-[10px] font-bold flex items-center gap-1"><Printer size={12}/> Imprimer dossier</button><button onClick={() => imprimerFormulaireCHF(focusedVerif)} className="bg-indigo-700 text-white px-2 py-1 rounded text-[10px] font-bold flex items-center gap-1"><Printer size={12}/> Rapport Dioumitrie</button><button onClick={() => setFocusedVerif(null)}><X size={14}/></button></div></div>
          {focusedVerif.modifiePar && (
            <p className="text-[10px] text-gray-400 -mt-2">Dernière modification par <span className="font-semibold text-gray-600">{focusedVerif.modifiePar}</span></p>
          )}
          {focusedVerif.numeroLot != null && (
            <div className="flex items-center gap-2 text-xs bg-indigo-50 border border-indigo-200 rounded-lg p-2">
              <span className="text-indigo-800">📦 Ce dossier fait partie du <strong>Lot {focusedVerif.numeroLot}</strong> de {focusedVerif.ongPartenaire}. Une correction reste possible via "Modifier/corriger" — pense à réimprimer le lot ensuite pour que le partenaire reçoive la version à jour.</span>
            </div>
          )}
          {onChangerTypeOng && peutModifier && (
            !editTypeArchiveOuvert ? (
              <div className="flex items-center gap-2 text-xs bg-gray-50 border rounded-lg p-2">
                <span className="font-bold text-purple-700">{focusedVerif.ongPartenaire || 'Privé'} - {focusedVerif.typePatient === 'ONG' ? 'Partenaire' : 'Privé'}</span>
                <button onClick={()=>{ setNouveauTypeArchive(focusedVerif.typePatient||'ONG'); setNouvelOngArchive(focusedVerif.ongPartenaire||''); setEditTypeArchiveOuvert(true); }} className="text-[10px] font-bold text-blue-600 underline">✏️ Changer Privé/Partenaire</button>
              </div>
            ) : (
              <div className="flex gap-1.5 items-center bg-gray-50 border rounded-lg p-2 flex-wrap">
                <select value={nouveauTypeArchive} onChange={e=>setNouveauTypeArchive(e.target.value)} className="border rounded p-1 text-xs bg-white">
                  <option value="ONG">🏥 Partenaire</option><option value="PRIVE">💳 Privé</option>
                </select>
                {nouveauTypeArchive === "ONG" && (
                  <select value={nouvelOngArchive} onChange={e=>setNouvelOngArchive(e.target.value)} className="border rounded p-1 text-xs bg-white">
                    <option value="">-- Partenaire --</option>{listeOng.map(o => <option key={o} value={o}>{o}</option>)}
                  </select>
                )}
                <button onClick={async ()=>{ await onChangerTypeOng(focusedVerif.id, nouveauTypeArchive, nouveauTypeArchive==="ONG"?nouvelOngArchive:""); setFocusedVerif(f => f ? { ...f, typePatient: nouveauTypeArchive, ongPartenaire: nouveauTypeArchive==="ONG"?nouvelOngArchive:"" } : f); setEditTypeArchiveOuvert(false); }} className="bg-emerald-700 text-white text-[10px] font-bold px-2 py-1 rounded"><Check size={10}/></button>
                <button onClick={()=>setEditTypeArchiveOuvert(false)} className="border text-[10px] font-bold px-2 py-1 rounded"><X size={10}/></button>
              </div>
            )
          )}
          <div className="space-y-1.5"><span className="text-[10px] font-bold text-gray-400 uppercase block">1. Ventilation par fiches</span><div className="grid grid-cols-1 gap-1">{focusedVerif.fiches?.map(f => <div key={f.id} className="p-2 bg-gray-50 border rounded-lg font-mono text-[11px] flex justify-between items-center"><span>Fiche N°{f.numeroFiche}</span><div className="flex items-center gap-2"><span className="font-bold text-gray-800">{formatPrix(f.totalGlobal)}</span><button onClick={() => imprimerFiche(f)} className="text-gray-500 hover:text-blue-600 p-1"><Printer size={14}/></button></div></div>)}</div></div>
          <div className="space-y-1.5 border-t pt-2"><span className="text-[10px] font-bold text-gray-400 uppercase block">2. Cumul analytique complet</span><div className="bg-white p-3 rounded-lg border shadow-inner font-mono text-[11px] space-y-1"><div className="grid grid-cols-2 font-bold text-gray-800 border-b pb-1.5 mb-1.5"><span>CATÉGORIE</span><span className="text-right">TOTAL</span></div>{(() => { const cumul = {}; CATEGORIES_LISTE.forEach(c => cumul[c.key] = 0); focusedVerif.fiches?.forEach(f => { Object.keys(f.breakdown).forEach(k => { if (cumul[k] !== undefined) cumul[k] += f.breakdown[k]; }); }); return CATEGORIES_LISTE.map(cat => { const mCat = cumul[cat.key]; if (mCat === 0) return null; return <div key={cat.key} className="grid grid-cols-2 py-0.5 text-gray-600 border-b border-dashed border-gray-100"><span>• {cat.label}</span><span>{formatPrix(mCat)}</span></div>; }); })()}<div className="grid grid-cols-2 pt-2 font-black text-sm text-blue-950 border-t-2"><span>TOTAL SÉJOUR :</span><span>{formatPrix(focusedVerif.totalGlobal)}</span></div></div></div>
        </div>
      )}
    </div>
  );
}

module.exports = HistoriqueVerifPanel;
