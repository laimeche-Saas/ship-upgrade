# Ship Upgrade – Surclassement des passagers

## Lancer dans Visual Studio Code
1. Installer Node.js (v18+).
2. VS Code → *Fichier > Ouvrir le dossier…* → `ship-upgrade`.
3. Terminal : `npm install` puis `npm run dev`. Tests automatiques : `npm test`.
4. Ouvrir http://localhost:3000  (F5 pour déboguer).

## Structure
- `data/cabin-list.json` : départ, catégories, cabines et passagers lus dans le plan de cabinage PDF (Alicante - Oran, Cracovia)
- `data/prices.json` : table des prix de surclassement (de → vers, en € par place). EF = PS. À compléter.
- `src/reservationClient.js` : accès au système de réservation (lit le JSON → à remplacer par l'API réelle)
- `src/server.js` : API REST
- `public/` : page web (index.html, style.css, app.js)

## API
| Méthode | URL | Rôle |
|---|---|---|
| GET  | `/api/departure` | Départ du jour |
| GET  | `/api/bookings?status=EMBARKED` | Lecture des bookings (n°, nom, prénom, statut) |
| POST | `/api/bookings/:n/status` `{status}` | Check-in puis embarquement |
| GET  | `/api/bookings/:n/upgrade-options` | Catégories de surclassement, prix et installations vides |
| GET  | `/api/prices` | Table des prix |
| GET  | `/api/cabins` | Cabines + état |
| POST | `/api/cabins/:id/assign` `{bookingNumber}` | Attribuer une cabine vide (passager embarqué uniquement) |

## Couleurs
Modifiables en haut de `public/style.css` (`--empty`, `--reserved`, `--occupied`).

## Pages
- `/` : plan des installations, liste des dossiers, fenêtre de surclassement (lits, prix, modification)
- `/statement.html` : état consolidé de la traversée (QR code, lignes de paiement/annulation, somme finale)
- `/receipt.html?op=OP-0001` : reçu imprimable d'un surclassement ou d'une modification

## Règles
- Une installation contient des lits (7101A, 7101B…). Suite = 1 grand lit pour 2 personnes. Fauteuil = 1 place.
- Un surclassement exige un passager embarqué, une installation vide et assez de places pour tous les passagers du dossier.
- Prix : `data/prices.json` (par place, et prix fixe pour la suite A6E = 200 €).
- Modifier un surclassement : ligne d'annulation (négative) + nouvelle ligne de paiement.

## Pages
- `/` : plan du navire (tuiles divisées par lit), liste des dossiers, fenêtre de surclassement
- `/statement.html` : état journalier des surclassements (recette de la traversée), QR code, 2 cadres de signature
- `/receipt.html?op=OP-0001` : reçu en 3 copies P / B / R (numéros R-0000001/2026, P-0000001/2026, B-0000001/2026)
- `/admin.html` : utilisateurs et opérations par utilisateur, tarification, plans de cabinage (import PDF d'autres départs, Commandant et Commissaire)
- `/guide.html` : guide d'utilisation complet (s'ouvre aussi directement dans le navigateur)

## Connexion
Comptes de démonstration (à remplacer ; mots de passe hachés dans `data/users.json`) : `admin` / `admin2026` (toutes les opérations),
`reception` / `reception2026`, `commissaire` / `commissaire2026`, `commercial` / `commercial2026`, `responsable` / `responsable2026`, `cabinier` / `cabinier2026`.
L'identifiant peut être remplacé par les initiales. Les opérations de chaque utilisateur se règlent dans la page Administration.

## Données
- `data/cabin-list.json` : départ, catégories, cabines (lits) et passagers lus dans le plan de cabinage PDF
- `data/prices.json` : tarification (modifiable dans la page Administration)
- `data/users.json`, `data/roles.json` : utilisateurs et modèles d'opérations par fonction
- `data/departures/` : plans importés ; `data/departures-meta.json` : Commandant et Commissaire ; `data/counters.json` : numéros de référence des états (CRA-00000001-2026), à conserver
- Les dossiers, cabines et opérations sont en mémoire (remis à zéro au redémarrage) ; `src/reservationClient.js` est la couche à brancher sur le système de réservation.

## Règles de gestion principales
- Toutes les catégories sont des destinations ; la disponibilité réelle des lits décide (« 0 disponible »).
- Surclassement payant (50 € le lit, suite 200 € entière, modifiable dans la page Administration) ou changement gratuit (0 €) avec motif obligatoire : geste commercial, cabine hors service, VIP + n° de bon de protocole.
- Cabine exclusive (un dossier tient tous les lits ; le lit acheté non occupé reste RÉSERVÉ) ou partagée (réservée aux femmes ou aux hommes selon le sexe des occupants). Le sexe est dans `passengers[].gender` ; il doit venir du système de réservation.
- États LP / LS / OP / OS pour les cabines et les suites seulement (pas les fauteuils).

## Passagers : un par ligne, et sans installation
- Un dossier de réservation est décortiqué : chaque passager est une ligne (`303475-2` = dossier 303475, passager 2), avec le même numéro de réservation ; il s'embarque, se surclasse et paie séparément.
- Un passager sans installation (billet sans cabine ni fauteuil) s'ajoute à la main (nom, prénom, n° de réservation) avec le bouton « Sans installation » ; il peut viser toutes les classes aux mêmes prix. Son origine tarifaire est `NONE` (le prix `NONE → PS`, fauteuil acheté à bord, est à saisir dans la tarification).
- Les identifiants d'API des passagers sont de la forme `<n° de réservation>-<n° de passager>`.

## Plusieurs départs
Le départ d'exemple vient de `data/cabin-list.json`. D'autres départs s'importent depuis un plan de cabinage PDF (page Administration, onglet Plans de cabinage) ; le choix du départ se fait en haut de la page principale. L'API accepte `?dep=<id>` sur toutes les routes.

## Tests
`npm test` (les tests utilisent des copies temporaires de `users.json` et `prices.json`).
