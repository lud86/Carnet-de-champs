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
- **Biomasse colza** (entrée et sortie d'hiver) : image Sentinel-2 dégagée la plus récente de la période, 10 bandes, LAI par le réseau de neurones du processeur biophysique S2 de l'ESA (coefficients de la version publiée par Sentinel Hub), NDRE et NDVI. Pesées (kg/m² vert) saisies sur la carte ou importées en CSV (latitude, longitude, biomasse), partagées entre toutes les parcelles d'une même campagne et d'un même stade ; régression linéaire biomasse = a + b × indice avec R² et erreur moyenne ; la carte de biomasse devient une couche pour les zones et la modulation.
- **Dose d'azote colza** : bilan du référentiel GREN Nouvelle-Aquitaine (annexe 2.4) appliqué cellule par cellule : X = (Pf + Rf) − (Pi + Ri + M + Fleg + Fass + Mha + Nirr + Xa), Pf = 7 kg N/q × objectif (plafond 330), Pi = MV SH × 65, ou en cas de baisse depuis l'entrée d'hiver Pi = Nabs SH + ½ (Nabs EH − Nabs SH) / 1,35 avec Nabs EH = MV EH × 50 ; dose plafonnée à 250 kg N/ha ; valeurs par défaut du référentiel selon la profondeur du sol ; « Préparer la modulation » crée 4 zones de dose et la carte de modulation azote.
- **Zones** : k-moyennes en 3 à 5 classes sur n'importe quelle couche, lissage par filtre majoritaire, zones dessinées à la main (zone de comparaison ou rattachement à une classe). Tableau de comparaison toutes couches.
- **Proposition de modulation à partir de l'historique** (onglet Modulation) : potentiel = moyenne des cartes choisies ramenées à la médiane de la parcelle (rendements de toutes les années et cultures, NDVI moyens) ; zones de potentiel (k-moyennes, lissage) et zone « instable » si l'écart-type entre années dépasse le seuil ; semis : dose de référence ± écart selon la stratégie (compenser pour céréales, colza et pois, valoriser pour maïs et tournesol, valeurs indicatives modifiables), conversion en kg/ha avec le PMG ; azote : dose moyenne + b × objectif × (potentiel − 1), b du référentiel GREN Nouvelle-Aquitaine.
- **Modulation** : dose par zone, bornes mini/maxi, export shapefile WGS84 (colonne `RATE`) et GeoJSON.

## Stockage

Tout est dans le navigateur (IndexedDB). Le bouton « Exporter la sauvegarde » produit un JSON qui servira aussi à charger le futur serveur.

## Prévu ensuite

Serveur (PostGIS + stockage des images), mise à jour automatique des images, Sentinel-1 et fusion S2/Landsat, import ISO-XML, export ISO-XML pour AmaTron / IntelliView, synchronisation avec le Carnet de Champs.
