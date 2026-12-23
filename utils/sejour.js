// utils/sejour.js
// 23/12 (Esdras) : afficher la date de sortie dans le détail d'un lot (à côté de la date d'entrée), et
// sur l'écran « Contrôle final » avant Archiver, sous le nom du patient : date d'entrée, date de sortie
// et type de lit. Lu sur les fiches du dossier (rawState), même règle que la période de séjour de l'Excel
// du lot : une date seule vaut séjour d'un jour. Entrée = la plus ancienne, sortie = la plus tardive,
// lits = chaque type choisi sur une période datée (dans l'ordre, sans doublon). Aucun appel serveur.
const { CONFIG_LITS } = require('./constants');

const SANS_DATE = '—';
const DATE_ISO = /^\d{4}-\d{2}-\d{2}$/;
const formaterJour = (iso) => iso.split('-').reverse().join('/');

function resumeSejourFiches(fiches) {
  const periodes = [];
  (fiches || []).forEach(f => {
    const rs = (f && f.rawState) || {};
    const ajouter = (e, s, lit) => {
      const ent = DATE_ISO.test(e || '') ? e : (DATE_ISO.test(s || '') ? s : null);
      const sor = DATE_ISO.test(s || '') ? s : ent;
      if (ent) periodes.push({ ent, sor, lit });
    };
    ajouter(rs.dateEntree1, rs.dateSortie1, rs.typeLit1);
    if (rs.multiPeriode) ajouter(rs.dateEntree2, rs.dateSortie2, rs.typeLit2);
  });
  if (periodes.length === 0) return { entree: SANS_DATE, sortie: SANS_DATE, lits: SANS_DATE };
  const entree = periodes.map(p => p.ent).sort()[0];
  const sortie = periodes.map(p => p.sor).sort().pop();
  const lits = [];
  periodes.forEach(p => {
    const nom = p.lit ? ((CONFIG_LITS[p.lit] && CONFIG_LITS[p.lit].nom) || p.lit) : null;
    if (nom && !lits.includes(nom)) lits.push(nom);
  });
  return { entree: formaterJour(entree), sortie: formaterJour(sortie), lits: lits.length > 0 ? lits.join(' / ') : SANS_DATE };
}

module.exports = { resumeSejourFiches, SANS_DATE };
