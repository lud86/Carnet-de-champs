# Carto Plaine — version 1

Plateforme de cartographie des parcelles : contours AgOpenGPS, NDVI Sentinel-2 et Landsat, cartes de rendement, zonage et cartes de modulation.

## Mise en ligne

Carto Plaine est servi dans le dossier `carto/` du dépôt du Carnet de Champs : https://lud86.github.io/Carnet-de-champs/carto/

Comme les deux applis sont sur le même site, Carto Plaine réutilise la connexion GitHub du Carnet (même navigateur) : à chaque ouverture, il relit les champs, les interventions et les récoltes YieldFlo du Carnet. Le Carnet ouvre Carto Plaine sur un champ (`carto/#f=<id>`) ou sur une récolte (`carto/#f=<id>&h=<id>`).

Les bibliothèques sont incluses dans `lib/`, l'appli ne dépend d'aucun CDN.

## Fonctionnement

- **Parcelles** : import du dossier `Fields` d'AgOpenGPS (Field.txt + Boundary.txt, sinon Field.kml), option couverture (Sections.txt). Aussi KML, GeoJSON, shapefile zippé.
- **Satellite** : Sentinel-2 L2A via Earth Search (AWS), Landsat 8/9 Collection 2 L2 via Microsoft Planetary Computer. Seule la fenêtre de la parcelle est lue dans les COG. Nuages masqués avec SCL (S2) et QA_PIXEL (Landsat). NDVI ramené sur une grille de 10 m propre à chaque parcelle.
- **Rendement** : dossier .cn1 brut de la console Case IH Pro 700 / New Holland IntelliView IV, zippé (format décodé dans `adm.js` en le comparant point par point à l'export ADAPT de la même carte : positions exactes, tonnages à ±3 %), fichier .jddm (export ADAPT des consoles Case IH / New Holland : toutes les parcelles et saisons d'un coup, lu dans un Web Worker par `adm.js`, rendement calculé point par point à partir de la masse récoltée et de la surface, ramené aux normes d'humidité), shapefile zippé, CSV YieldFlo, GeoJSON. Nettoyage : zéros, vitesse < 2 km/h, demi-tours (> 30° entre deux points), valeurs hors 2 × écart interquartile, écart > 40 % à la médiane des voisins dans 15 m. Interpolation inverse distance sur la grille de 10 m.
- **Biomasse et azote absorbé** (entrée et sortie d'hiver, par culture) : image Sentinel-2 dégagée la plus récente de la période, 10 bandes, LAI par le réseau de neurones du processeur biophysique S2 de l'ESA (coefficients de la version publiée par Sentinel Hub), NDRE et NDVI. Pesées (kg/m² vert) saisies sur la carte ou importées en CSV (latitude, longitude, biomasse), partagées entre toutes les parcelles d'une même campagne et d'un même stade ; régression linéaire biomasse = a + b × indice avec R² et erreur moyenne ; la carte de biomasse devient une couche pour les zones et la modulation.
- **Références d'un autre outil (Farmstar…)** : import CSV (parcelle, code, surface_ha, culture, stade EH/SH, date de l'image, biomasse en kg/m² vert). Chaque référence est rattachée à une parcelle (nom, puis surface en cas d'homonymes, ou choix manuel). Le bouton « Calculer les images des références » prend pour chaque parcelle l'image Sentinel-2 dégagée la plus proche de la date (± 10 jours, au moins 30 % de la parcelle visible, la date la plus proche étant préférée), puis chaque référence devient un point de calage (moyenne de l'indice sur la parcelle ↔ biomasse de la référence), au même titre que les pesées.
- **Azote absorbé par culture** : colza en vert = MV × 50 (entrée d'hiver) ou × 65 (sortie d'hiver), référentiel GREN Nouvelle-Aquitaine annexe 2.4 ; pesées en matière sèche = MS × teneur critique (blé : Justes et al. 1994, 5,35·W^-0,442 plafonnée à 4,4 % sous 1,55 t MS/ha, appliquée aux autres céréales d'hiver ; colza : Colnenne et al. 1998) ; ou valeur analysée en kg N/ha. Céréales sans pesée : référence selon le nombre de talles primaires (10 à 40 kg N/ha, annexe 2.1.b tableau 4, source Arvalis). Cultures de printemps : 0 (bilan ouvert au 1er février, annexe 2.2.a). Tableau de synthèse : azote absorbé moyen par culture, pondéré par la surface, sur toutes les parcelles calées de la campagne et du stade. Les pesées sont propres à chaque culture et à chaque unité.
- **Dose d'azote colza** : bilan du référentiel GREN Nouvelle-Aquitaine (annexe 2.4) appliqué cellule par cellule : X = (Pf + Rf) − (Pi + Ri + M + Fleg + Fass + Mha + Nirr + Xa), Pf = 7 kg N/q × objectif (plafond 330), Pi = MV SH × 65, ou en cas de baisse depuis l'entrée d'hiver Pi = Nabs SH + ½ (Nabs EH − Nabs SH) / 1,35 avec Nabs EH = MV EH × 50 ; dose plafonnée à 250 kg N/ha ; valeurs par défaut du référentiel selon la profondeur du sol ; « Préparer la modulation » crée 4 zones de dose et la carte de modulation azote.
- **Zones** : k-moyennes en 3 à 5 classes sur n'importe quelle couche, lissage par filtre majoritaire, zones dessinées à la main (zone de comparaison ou rattachement à une classe). Tableau de comparaison toutes couches.
- **Proposition de modulation à partir de l'historique** (onglet Modulation) : potentiel = moyenne des cartes choisies ramenées à la médiane de la parcelle (rendements de toutes les années et cultures, NDVI moyens) ; zones de potentiel (k-moyennes, lissage) et zone « instable » si l'écart-type entre années dépasse le seuil ; semis : dose de référence ± écart selon la stratégie (compenser pour céréales, colza et pois, valoriser pour maïs et tournesol, valeurs indicatives modifiables), conversion en kg/ha avec le PMG ; azote : dose moyenne + b × objectif × (potentiel − 1), b du référentiel GREN Nouvelle-Aquitaine.
- **Modulation** : dose par zone, bornes mini/maxi, export shapefile WGS84 (colonne `RATE`) et GeoJSON.

## Stockage

Tout est dans le navigateur (IndexedDB). Le bouton « Exporter la sauvegarde » produit un JSON qui servira aussi à charger le futur serveur.

## Prévu ensuite

Serveur (PostGIS + stockage des images), mise à jour automatique des images, Sentinel-1 et fusion S2/Landsat, import ISO-XML, export ISO-XML pour AmaTron / IntelliView, synchronisation avec le Carnet de Champs.


## Serveur de cartes (GitHub Actions + Cloudflare R2)

Chaque nuit, la tâche `.github/workflows/carto-sync.yml` lance `scripts/carto_sync/sync.py` :
parcelles lues dans le Carnet, images Sentinel-2 (Earth Search, depuis 2015) et Landsat 4 à 9 (Planetary Computer, depuis 1984)
traitées de la plus récente à la plus ancienne, NDVI découpé sur la grille de 10 m de chaque parcelle, NDVI au pic de chaque
année, stockage dans un bucket Cloudflare R2. La tâche reprend là où elle s'était arrêtée : le premier remplissage de tout
l'historique prend quelques nuits, ensuite seules les nouvelles images sont traitées.

Fichiers dans le bucket, sous la clé des données (`DATA_PREFIX`) :
- `index.json` : parcelles, années disponibles, avancement ;
- `state.json` : images déjà traitées ;
- `fields/<id>/<année>.json` : toutes les images de l'année (NDVI × 10 000 en entiers 16 bits, compressés zlib, base64) ;
- `fields/<id>/peaks.json` : NDVI au pic de chaque année.

Secrets du dépôt (Settings > Secrets and variables > Actions) : `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`,
`R2_BUCKET`, `DATA_PREFIX`, `CARNET_REPO`, `CARNET_PATH`, `CARNET_TOKEN`.

Règle CORS du bucket (Settings > CORS Policy) :
`[{"AllowedOrigins":["https://lud86.github.io"],"AllowedMethods":["GET","HEAD"],"AllowedHeaders":["*"],"MaxAgeSeconds":3600}]`

Essai local, sans R2 : `CARNET_FILE=carnet.json OUT_DIR=out python scripts/carto_sync/sync.py` (variable `STAC_MOCK` pour des catalogues simulés).

## Sauvegarde sur GitHub

Biomasses, références, pesées, zones, modulations, rendements et parcelles sont compressés dans `carto-plaine/sauvegarde.json.gz`, à côté du fichier du Carnet dans le dépôt de données, avec le jeton du Carnet. Envoi automatique 2 minutes après chaque modification (et à la fermeture de l'onglet s'il reste des modifications), boutons « Envoyer sur GitHub » et « Récupérer depuis GitHub » dans l'onglet Parcelles. Sur un nouvel appareil connecté au Carnet, la sauvegarde est récupérée à la première ouverture ; la récupération n'écrase jamais ce qui existe déjà sur l'appareil. Les images satellite, recalculables, n'y sont pas.

## Blé : dose d'azote fin montaison

Stade « Fin montaison » (blé tendre, blé dur ; images du 25/03 au 10/05), unité « dose conseillée (kg N/ha) ». Calé sur les conseils Farmstar 2025 (21 parcelles) :
- dose moyenne de la parcelle = a + b × LAI moyen (+ écart de la variété, ramené vers 0 selon le nombre de parcelles), calée sur les références par parcelle ; ou dose fixée par l'utilisateur. Sur 2025 : R² 0,43 à la parcelle (± 14 kg N/ha), la variété n'améliore pas la prévision sur une seule campagne ;
- modulation : dose du pixel = dose moyenne − 56 × (LAI du pixel / LAI moyen − 1), bornée à 0–150, 0 si NDVI < 0,35 (sol nu). Pente calée sur 13 000 pixels de 15 cartes Farmstar bien superposées (R² intra-parcelle 0,55) ; avec la bonne dose moyenne, la carte reproduit celles de Farmstar à R² 0,69 (± 15 kg N/ha).

## Modifier un contour

Onglet Parcelles, « Modifier le contour » : sommets à faire glisser, points milieux pour en ajouter, mode « Supprimer des points », annulation. À l'enregistrement : nouvelle grille, images, biomasses, zones et modulations de la parcelle effacées (à recalculer), cartes de rendement refaites à partir des points de récolte, contour envoyé au Carnet (fichier de données GitHub, champ `boundary` en [[lat, lon]] et `areaHa`). « Boundary.txt pour AgOpenGPS » écrit le contour dans le plan local du champ (origine StartFix de Field.txt, gardée à l'import du dossier AgOpenGPS ou demandée) : est, nord, cap en radians, même sens de parcours que l'ancien contour. À copier dans le dossier du champ (garder l'ancien), puis refaire la tournière dans AgOpenGPS.

## Comparer deux cartes

Bouton « Comparer » (en-tête) : deux cartes synchronisées de la parcelle (déplacement et zoom), chacune avec sa couche (images NDVI, NDVI au pic, rendements et leurs variables, biomasse, azote absorbé, dose fin montaison, LAI, zones, modulation). Sous le pointeur (ou au toucher), un repère sur les deux cartes et la valeur de chaque couche. « Dessiner une zone » : la zone apparaît sur les deux cartes, avec pour chaque couche la moyenne dans la zone, la plage 5–95 % et l'écart à la moyenne de la parcelle (répartition par zone pour la couche Zones).

## Zones de potentiel sur plusieurs années

Onglet Zones. Chaque année est ramenée à la médiane de la parcelle (100 %), ce qui rend les cultures comparables ; le rendement sert en priorité, le NDVI au pic de l'année (remis à l'échelle de la dispersion des rendements) complète là où la carte de rendement manque. Filtre par culture (ex. blé seulement). Classes : faible et stable, moyen, fort et stable, instable (écart entre années au-dessus du seuil). Tableau année par année ; couches « Potentiel pluriannuel » et « Écart entre années » disponibles dans Comparer, et zones utilisables pour la modulation.

## Blé fin montaison : méthode INN (sans calage)

Biomasse W = m × LAI (1,2 t MS/ha par point de LAI par défaut) ; azote absorbé QN = k × chlorophylle du couvert (réseau LAI_Cab du processeur biophysique ESA, 0,6 kg N/ha par µg/cm² par défaut) ; INN = QN / (10 × W × Nc(W)), Nc de Justes (5,35·W^-0,442). Dose = (INN visé × besoin à floraison − QN − fourniture du sol) / CAU, besoin pour une biomasse à floraison de 0,13 × objectif (q/ha), INN visé 0,9 (protéines) ou 1 (améliorant), plafonnée au reste du bilan (dose totale prévue − apports). Alerte si le dernier apport a moins de 20 jours à la date de l'image ou moins de 15 mm de pluie (Open-Meteo). Paramètres modifiables, à affiner avec des prélèvements de plantes ; le calage sur les références Farmstar reste disponible.

## Carte Farmstar, bandes et zones d'essai

Biomasse, blé fin montaison : import de la carte Farmstar (shapefile .zip ou GeoJSON en WGS84, colonne de dose détectée), ramenée sur la grille de la parcelle, visible dans Comparer. Modulation : « Tracer une bande » (début puis fin, largeur en m) crée une bande d'essai avec sa dose (saisie, ou moyenne de la carte Farmstar sous la bande), ajoutée comme zone de la modulation et gardée quand on refait la modulation. Comparer : « Enregistrer la zone » garde une zone dessinée ; « Zones enregistrées » rouvre une bande ou une zone sur n'importe quelle carte, par exemple le rendement de la récolte suivante. Bandes et zones sont synchronisées entre appareils (meta 'trials').

## Périmètre d'isolement

Écran Tracés (bouton « Tracés » de l'en-tête : une seule carte, avec « Dessiner une zone »), bouton « Périmètre » : tampon de la distance choisie autour de la zone dessinée ou enregistrée (sinon du contour de la parcelle), calculé avec Turf (lib/turf.min.js, chargé à la demande). Parcelles du Carnet et parcelles voisines du RPG (WFS IGN `RPG.LATEST:parcelles_graphiques`, dernière déclaration publiée) qui touchent le tampon, avec culture déclarée et distance bord à bord ; filtre « Maïs seulement ». Tracés s'ouvre sur la photo aérienne seule (une couche peut être choisie au-dessus).

## Applications RateController

Le Carnet (onglet Récoltes, tablette du tracteur) lie `Documents\RateController` et lit `Jobs\*\RateData.csv` (un point par seconde : position, AppliedRate1…5, largeur) et le profil (`Profiles\*\*.rcs` : nom du produit, unité). Par champ, jour et produit : surface (distance × largeur), quantité, dose moyenne et grille 10 m (base64, `scale` si dose > 254), dans `applications` du fichier du Carnet. Carto Plaine les montre dans Comparer (« Application <date> », couche « Dose appliquée »).

## Passages d'irrigation

Écran Tracés, bouton « Irrigation » : distance à la bordure, largeur maximale entre passages, alignement (bordures principales du contour simplifié, ou axe du plus petit rectangle englobant ; « Automatique » les essaie toutes). Passages parallèles, premier à la distance choisie de la bordure de référence, écartement régulier ≤ largeur max, arrêt à la même distance des bouts ; contour de la zone dessinée s'il y en a une. Courbes : si le rayon mini des courbes est > 0 (1000 m par défaut), une bordure courbe sans angle vif donne aussi une proposition en arc de cercle de rayon ≥ ce minimum, tous les passages étant le même arc décalé (même courbure). Portée du canon (45 m par défaut) : chaque passage arrose jusqu'à la portée sur les côtés et au-delà des bouts ; en rouge la surface non arrosée (pointes, bouts), en orange clair l'eau envoyée hors du contour. Classement : nombre de passages, passages courts (< 150 m), surface non arrosée, longueur totale, ligne droite avant courbe à égalité ; la première proposition est conseillée. Export KML des passages.

## Jalonnage du pulvérisateur

Écran Tracés, bouton « Pulvérisateur » : largeur de rampe, tours de tournière, vitesse, durée d'un demi-tour, alignement (mêmes axes que l'irrigation). Passages tous les W m (premier à W/2 de la bordure de référence), arrêtés sur la tournière (W × tours). Temps = (longueur des passages + tournière) / vitesse + demi-tours (× 1,5 sur les bouts en biais de plus de 30°) ; recouvrement de la dernière passe, passages courts (< 100 m). Courbes : rayon mini réglable (120 m par défaut, 0 = pas de courbe), respecté par la référence et par chaque passage (pointes adoucies). Tours de tournière dessinés (contour décalé de W/2, 3W/2…, longueur réelle dans le temps) ; les passages s'arrêtent sur le bord intérieur de la tournière, côtés compris. Sens de travail fléché : aller-retour en partant de la bordure de référence (point vert = premier passage, point rouge = fin, pointillés = demi-tours) ; le KML suit cet ordre et ce sens. Proposition conseillée = la plus rapide. Export KML.

## Grille d'essai

Écran Tracés, bouton « Grille d'essai » : lignes × colonnes de carrés (largeur × longueur en m, allée entre carrés), orientés le long d'une bordure ou Nord-Sud / Est-Ouest, placés en touchant la carte (centre de la grille) ; ensuite la grille se déplace en la faisant glisser (souris ou doigt) et tourne librement (« Rotation », 0 à 179° depuis le nord, curseur, ±1° ou saisie). Ce que l'on teste : engrais azoté (kg N/ha), engrais ou produit (kg/ha), densité de semis (grains/ha) ou autre (unité libre) ; une valeur et une note par carré (A1 en haut à gauche). Carrés colorés selon la valeur ; toucher un carré sélectionne sa case. « Enregistrer » : essai gardé avec les zones (meta 'trials', kind 'grille', synchronisé) ; dans Comparer, « Zones enregistrées » l'affiche avec la moyenne de chaque carte par carré (rendement, biomasse…). « Mettre dans la modulation » : chaque carré devient une zone dessinée avec sa valeur, la modulation prend le type de l'essai. « Exporter (shapefile) » : un polygone par carré (RATE, CARRE, NOTE, UNITE).

## Lignes de guidage AgOpenGPS

Lues à l'import du dossier Fields : `TrackLines.txt` (AOG 5.7 et plus : lignes AB et courbes), `ABLines.txt` et `CurveLines.txt` (anciennes versions), converties avec l'origine du champ (`Field.txt`, StartFix). Gardées dans la parcelle (`guides`, synchronisé). Bouton « Lignes AOG » sur la carte principale (parcelle choisie seulement) et dans Comparer / Tracés : lignes AB en rose continu, prolongées sur toute la parcelle ; courbes en rose pointillé ; lignes de bordure en violet ; lignes masquées dans AOG non affichées. Toucher une ligne donne son nom. Réglage gardé (localStorage `cp-aog`).

## Relief et tournière d'AgOpenGPS

À l'import du dossier Fields : `Elevation.txt` (points latitude, longitude, altitude enregistrés par AOG) → grille de la parcelle (moyenne par case, trous comblés, lissage léger), meta `elev|parcelle` ; couches « Altitude AgOpenGPS », « Relief relatif » (0 = médiane) et « Pente (%) », groupe « Relief (AgOpenGPS) » de l'onglet Cartes et de Comparer. `Headland.txt` (même format que Boundary.txt) → `headland` de la parcelle, ligne cyan avec les lignes AOG ; le pulvérisateur l'utilise (case « Tournière d'AgOpenGPS ») : passages arrêtés sur son bord intérieur, nombre de tours = largeur moyenne / largeur de rampe.

## Modifier et réexporter vers AgOpenGPS

Écran Tracés, bouton « AgOpenGPS » : lignes de guidage de la parcelle (renommer, masquer, décaler de n m à droite / à gauche du sens A → B, supprimer), « Nouvelle ligne AB » (deux points touchés sur la carte), « Ligne sur le 1er passage tracé » (proposition choisie du pulvérisateur ou de l'irrigation : ligne AB ou courbe), « Recréer la tournière » à n m du bord (tampon négatif Turf). Exports `TrackLines.txt` (format AOG 5.7+ : nom, cap, A, B, décalage, mode 2 AB / 4 courbe, visible, points « e,n,cap »), `Headland.txt` et `Boundary.txt`, dans le repère du champ (origine Field.txt, demandée si inconnue). À copier dans le dossier du champ, champ fermé dans AOG.

## Champs d'AgOpenGPS : créer, mettre à jour, supprimer

Onglet Parcelles, « Relier le dossier Fields » (API File System Access, Chrome/Edge sur PC ou tablette ; poignée gardée dans la base `cartoplaine-handles`, non synchronisée) : liste des champs AOG, « Mettre à jour » (Boundary.txt, Headland.txt, TrackLines.txt ; anciens fichiers copiés dans `_avant_carto_<date>` du dossier du champ), « Supprimer d'AOG » (copie dans `Fields/_supprimes_carto/` puis retrait), « Créer » pour les parcelles absentes (Field.txt avec origine au centre de la parcelle, ou origine AOG connue, plus les fichiers vides attendus : Sections, Contour, Flags, RecPath, Elevation). Fiche de la parcelle : « Créer / Mettre à jour dans AgOpenGPS », ou sans dossier relié « Télécharger pour AgOpenGPS (.zip) » à décompresser dans Fields. Écran Tracés : une zone dessinée peut devenir une « Nouvelle parcelle ».
Option « Mettre à jour AgOpenGPS automatiquement (sur cet appareil) » (localStorage `cp-aog-auto`) : quand le contour, la tournière ou les lignes d'une parcelle qui existe dans le dossier relié changent (ici ou arrivés par la synchronisation), ses fichiers sont réécrits 3 s après ; empreinte du dernier contenu écrit dans `cp-aog-sig` (point de départ = état à l'activation) ; anciens fichiers copiés une fois par jour dans `_avant_carto_<AAAAMMJJ>`. Si Chrome a retiré l'autorisation, la mise à jour attend « Actualiser ». Le champ doit être fermé dans AOG.
Dans l'autre sens : avec le dossier Fields relié, si `TrackLines.txt` ou `Headland.txt` d'un champ a été modifié dans AgOpenGPS depuis la dernière lecture ou écriture par Carto Plaine (date du fichier, localStorage `cp-aog-mt`), lignes et tournière sont reprises dans Carto Plaine (AOG fait foi, pas de réécriture en retour) : à l'ouverture, au retour sur l'appli, toutes les minutes, avec « Actualiser », et avant chaque mise à jour automatique.

## Analyses de sol

Onglet Cartes, « Importer des analyses de sol (.zip) » (ou import d'un fichier : un shapefile avec des colonnes de teneurs est reconnu tout seul) : zonage eRM Fertilio de Terrena ou tout shapefile / GeoJSON de teneurs. Colonnes reconnues : pH (PHE), P2O5, K2O, MgO, CaO, MO, CEC, B, Cu, Mn, Zn, et le type de sol (NomProfil). Seuls les polygones qui portent des valeurs sont gardés ; ils sont reportés sur la grille de chaque parcelle qu'ils recouvrent (au moins 10 %), par la géométrie. meta `soil|parcelle|fichier` (synchronisé) ; groupe « Analyses de sol · <fichier> » dans Cartes et Comparer ; le type de sol est une couche par classes (légende par nom).

## Cartes de valeurs importées (résistivité…)

Même bouton (ou import d'un fichier) : shapefile de polygones issus d'une image (colonne DN, ou une seule valeur numérique), reprojeté avec son .prj (Lambert 93 accepté), un fichier par couche. DN 0 = classe la plus basse (paliers 0, 17, 29…, pixels isolés à 0 au milieu des mesures), reportée dans le contour des parcelles seulement. Reporté sur la grille de chaque parcelle recouverte (au moins 10 %), report limité à l'emprise de chaque polygone (milliers de petits polygones). meta `vmap|parcelle|lot`, groupe au nom du fichier dans Cartes et Comparer. Résistivité Géocarta : « Résistivité voie N (indice, a–b Ω·m) » d'après le nom du fichier ; les valeurs sont l'indice 0–255 de l'image, pas des Ω·m.

## Moduler à partir d'une carte

Onglet Modulation, en tête : « Carte » = toutes les cartes de la parcelle (rendements, biomasses, doses INN / Farmstar, analyses de sol, résistivité, relief, images, potentiel, zones). « Dose qui suit la carte » : deux valeurs de la carte (préremplies au 5e et 95e centile) et leur dose, ligne droite bornée, lissage 3 × 3, arrondi (au plus 15 niveaux) ; carte de dose : doses = valeurs de la carte. « Zones » : 2 à 5 classes (k-means lissées), ou une zone par classe pour une carte par classes (type de sol) ; doses à saisir. Le résultat remplace les zones et la modulation de la parcelle (export shapefile / GeoJSON comme avant).

## Renommer une parcelle

Onglet Parcelles, liste « Toutes les parcelles », bouton « Renommer » : le nom change, l'identifiant (et donc cartes, biomasses, zones, modulation, analyses…) reste ; liste et menu se retrient par ordre alphabétique. Le nom choisi (`renamed`) n'est plus écrasé par un nouvel import (dossier AgOpenGPS ou Carnet) ; le lien avec le dossier AgOpenGPS garde l'ancien nom de dossier (`aogName`). Recherche sur le nom actuel.

Import Field.kml (champ AgOpenGPS sans Boundary.txt) : seul le dossier « Boundaries » du KML est lu (le fichier contient aussi lignes AB, chemins, surfaces travaillées). Un champ importé avant avec un faux contour (source « AgOpenGPS (KML) ») et qui n'a pas de contour est retiré au réimport.
Avec la mise à jour automatique, tout ce qui est fait aux parcelles remonte dans AgOpenGPS (sur l'appareil où le dossier Fields est relié, à la prochaine ouverture) : contour, tournière, lignes ; **renommer** (dossier recopié sous le nouveau nom, `$FieldDir` de Field.txt mis à jour, ancien dossier gardé dans `_supprimes_carto/<nom>_ancien_nom_<date>`) ; **supprimer** avec ✕ (marque `aogdel|parcelle` synchronisée ; dossier retiré avec copie dans `_supprimes_carto`) ; **nouvelle parcelle** dessinée dans Tracés (`aogNew` : champ créé). Les retraits automatiques (faux contours KML) ne touchent pas à AgOpenGPS.

Supprimer une parcelle venue du Carnet de Champs : elle est mise dans la liste `carnet-hide` (meta synchronisée) et n'est plus recréée par la synchronisation avec le Carnet, et elle est retirée du Carnet comme le fait le Carnet lui-même : supprimée si elle n'a aucune intervention, sinon marquée « retirée » (grisée, historique gardé). Les parcelles masquées avant cette version sont retirées du Carnet à la synchronisation suivante. Sous la liste des parcelles, « n parcelle(s) du Carnet supprimée(s) ici » permet de la rétablir (dans le Carnet aussi si elle y était seulement « retirée »).
Carnet de Champs : les parcelles retirées depuis Carto Plaine sont notées dans `removedFields` (nom en minuscules) du fichier du Carnet ; le Carnet ne les réimporte plus de son dossier AgOpenGPS. Le Carnet fusionne désormais ses envois et ses rechargements GitHub (fusion à trois avec le dernier état connu) au lieu d'écraser ce qu'un autre appareil ou Carto Plaine a écrit.

## Suivi de la biomasse (onglet Biomasse)
Pour la parcelle et la campagne choisies (1er août → 31 juillet), chaque image Sentinel-2 lisible (≥ 90 % de la parcelle visible, sans voile) donne un point : LAI, biomasse estimée (m × LAI, paramètre INN), azote absorbé (k × chlorophylle du couvert), croissance en kg MS/ha/jour. Les nouvelles images sont cherchées toutes seules à l'ouverture de la parcelle (au plus toutes les 3 h), ou avec « Chercher les nouvelles images » / « Mettre à jour toutes les parcelles ». Gardé dans meta `biosuivi|parcelle|campagne` (synchronisé) ; « Carte » relit l'image pour afficher la carte de biomasse de cette date.
