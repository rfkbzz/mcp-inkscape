# mcp-inkscape

> Projet non officiel, sans lien avec le projet Inkscape ni la Software Freedom Conservancy, et non approuvé par eux. Inkscape™ est une marque de la Software Freedom Conservancy.

Serveur MCP (stdio) pour piloter Inkscape 1.x en ligne de commande sous Windows. Node.js 18 ou plus, **aucune dépendance**, rien à installer au premier lancement. Licence MIT.

## Outils
| Nom | Rôle |
|---|---|
| `inkscape_version` | Version, chemin utilisé, **comment il a été trouvé**, avertissements (Store, non ASCII). |
| `inkscape_query_all` | `--query-all` : id, x, y, largeur, hauteur de chaque objet (texte + JSON). |
| `inkscape_export` | SVG vers `.png`, `.pdf` ou `.svg`. Options : `width`, `dpi`, `area`, `export_id`, `plain_svg`, `text_to_path`, `overwrite`. |
| `inkscape_actions` | SVG + chaîne `--actions`, ex. `select-all;object-to-path;export-filename:out.svg;export-do`. |

## Configuration (Claude Desktop, Claude Code…)
```json
{ "mcpServers": { "inkscape": { "command": "node", "args": ["C:\\chemin\\vers\\mcp-inkscape\\server.js"] } } }
```
Variables facultatives : `INKSCAPE_PATH` (chemin de `inkscape.com` ou `inkscape.exe`), `INKSCAPE_TIMEOUT_MS` (120000 par défaut), `INKSCAPE_FIRST_TIMEOUT_MS` (180000, premier lancement), `INKSCAPE_NO_WARMUP=1` (désactive le préchauffage).

Où il cherche Inkscape, dans l'ordre : `INKSCAPE_PATH`, `Program Files\Inkscape\bin\inkscape.com`, puis le registre (lecture seule), puis `where inkscape`. Il avertit si le chemin est celui du Microsoft Store (`WindowsApps`).

## Garanties
- stdout ne transporte que le protocole MCP ; les logs vont sur stderr, et le stderr d'Inkscape est lu à part.
- Le serveur démarre en moins de 1 s ; Inkscape est préchauffé en arrière-plan après l'initialisation.
- Aucun processus n'est tué par son nom. Au timeout, seul l'arbre du processus lancé est arrêté (`taskkill /PID … /T`).
- Aucune locale n'est forcée, et les chemins non ASCII sont testés.
- `spawn` est appelé sans shell, avec un tableau d'arguments. Seules les extensions `.svg`, `.png` et `.pdf` sont acceptées, et aucun chemin ne peut commencer par `-` ni être un chemin réseau (`\\serveur\…`). Un export n'écrase pas un fichier existant sauf avec `overwrite: true`.

## Test
```
node test.js
```
Ce test crée un SVG dans un dossier temporaire dont le nom contient un accent et un espace. Il vérifie le protocole, l'export PNG (signature et largeur), `query_all`, `actions` et les refus de sécurité. Il affiche OK ou ÉCHEC.

## Limites
- Chaque appel relance Inkscape, ce qui prend 10 à 50 s sur une machine lente (20 à 45 s à froid). Si le démarrage à froid est lent, augmentez `INKSCAPE_TIMEOUT_MS`.
- Dans `inkscape_actions`, seuls les `export-filename` sont contrôlés (extension, refus d'écraser un fichier existant). Les autres actions sont transmises telles quelles à Inkscape, sans liste blanche.
- Testé uniquement sous Windows 11 avec Inkscape 1.4.4 et Node 24. La détection Microsoft Store et la recherche dans le registre n'ont pas été testées sur une vraie installation de ce type.

## Windows lent (démarrage d'Inkscape 20-45 s)
- Le serveur préchauffe Inkscape dès `initialized` (désactivable : `INKSCAPE_NO_WARMUP=1`).
- 1er lancement : délai 180 s (`INKSCAPE_FIRST_TIMEOUT_MS`), ensuite 120 s (`INKSCAPE_TIMEOUT_MS`). Un seul Inkscape tourne à la fois (file d'attente).
- Test : 13/13 OK sur PC saturé (export à froid 37 s).

## Glama
[![mcp-inkscape MCP server](https://glama.ai/mcp/servers/rfkbzz/mcp-inkscape/badges/score.svg)](https://glama.ai/mcp/servers/rfkbzz/mcp-inkscape)

Fiche sur Glama : [glama.ai/mcp/servers/rfkbzz/mcp-inkscape](https://glama.ai/mcp/servers/rfkbzz/mcp-inkscape). On peut y parcourir les outils du serveur, voir son score de qualité et le tester en ligne avec [MCP Inspector](https://glama.ai/mcp/inspector).

## Ce que ce projet ne contient pas
Aucun code, binaire ni logo d'Inkscape. Inkscape (licence GPL) doit être installé à part ; ce serveur ne fait que le lancer comme programme séparé.

## Avertissements
- Logiciel fourni « tel quel », sans garantie (licence MIT, voir LICENSE).
- inkscape_actions transmet les actions à Inkscape sans liste blanche : elles peuvent modifier ou écraser des fichiers.
- Code écrit avec l'aide d'une IA, signé InBle.
