<!--
FNXC:DeployWindowBound 2026-12-20-09:13 (RUFU-1305 install map):
The RUFU-1305 deliverable is two insert blocks plus one sourced library, and the card's own worktree
boundary could not read /home/schindler/bin — so every anchor here is written against the install maps
that already shipped (INSTALL-RUFU-1187.md, INSTALL-RUFU-1204.md) in the "Vlož hneď za riadok N" style,
with the measured-line-number snapshot caveat: re-verify the grep anchors before trusting a line number.
Nothing here installs anything: host scripts belong to the operator. No card can install this or read
the host log.
-->

# RUFU-1305 — inštalačná mapa (bound na deploy-window guard)

## 0. Čo to rieši

Deploy watchdog strážil podmienku, ktorú tento board nikdy neprodukuje: 971 odmietnutí za 9 dní (~22 %
všetkých passov), pretože stráž sčítavala mirror status karty `merging*` plus všetky `running` work itemy
na merge nodoch — a väčšina tých riadkov boli opustené zvyšky už uzavretých kariet (merané 2026-12-01:
11 z 12 riadkov patrilo kartám už v `done`). Watchdog beží ako NOVÝ proces každé 3 minúty
(`OnUnitActiveSec=3min`), takže žiadny counter v shell premennej nemôže prežiť tick — 971 odmietnutí sa
nikdy nezrátajú do úniku.

Tento blok robí čakanie **trvalé a ohraničené**:

1. **Knižnica `docs/deploy/fusion-merge-liveness-lib.sh`** — predikát, ktorý protokol už reklamoval
   (`. "$HOME/bin/lib/fusion-merge-liveness.sh"` v `docs/deploy-handoff.md` krok 3). Oddeľuje živé
   držiaky od terminal-lane odpadu a nikdy nepremení neprečítané meranie na nulu.
2. **Blok `docs/deploy/fusion-prod-redeploy-window-block.sh`** — trvalá epizóda odmietnutia v stavovom
   adresári (nie premenná), únikové prahy, užšia pozitívna podmienka dôkazu a záznam rozhodnutia pri
   každom odmietnutí aj uvoľnení.

## 1. Inštalácia knižnice

```bash
mkdir -p "$HOME/bin/lib"
cp docs/deploy/fusion-merge-liveness-lib.sh "$HOME/bin/lib/fusion-merge-liveness.sh"
bash -n "$HOME/bin/lib/fusion-merge-liveness.sh" && echo LIB-OK
```

Knižnica sa **zdrojuje** v skripte, nie kopíruje do neho:

```bash
. "$HOME/bin/lib/fusion-merge-liveness.sh"
```

## 2. Kotvy pre oba vstupy do `~/bin/fusion-prod-redeploy-on-landing.sh`

### PART A — definície (za RUFU-1187 freeze block PART A)

Vlož **hneď za riadok, kde končí RUFU-1187 freeze block PART A** (teda tesne pred PART B komentárom
bloku freezu). Kópíruj celý `docs/deploy/fusion-prod-redeploy-window-block.sh` **okrem** záverečného
PART B komentára. Pred blok pridaj:

```bash
. "$HOME/bin/lib/fusion-merge-liveness.sh"   # knižnica predikátu (RUFU-1305)
```

Kotva musí spĺňať: je pod `set -euo pipefail`, PATH a `STATE_DIR`, a nad prvým `exit`. Premenné, ktoré
blok berie zo skriptu: `STATE_DIR` (r. 39 v inštalovanom skripte), `HOME` (r. 58).

### PART B — jedna riadok, ktorý nahrádza dva odbery

Vlož **hneď pred riadok s `M1=$(merging_now); sleep 60; M2=$(merging_now)`** (v inštalovanom skripte
zvyčajne r. 361 podľa INSTALL-RUFU-1187.md). Nahrádza **oba odbery aj ich porovnanie** jedným volaním:

```bash
window_acquire "$DATABASE_URL" "$TASK_ID" || {
  rc=$?
  case "$rc" in
    1) log "merge-busy — okno nie je čisté"; notify "merge-busy" "RUFU-1305: merge front not clear; redeploy withheld."; exit 0 ;;
    2) log "merge-liveness-lib-missing"; notify "merge-liveness-lib-missing" "RUFU-1305: merge-liveness library not sourced."; exit 0 ;;
    3) log "freeze-lever-missing"; notify "freeze-lever-missing" "RUFU-1305: freeze block not sourced."; exit 0 ;;
    4) log "drain-deadline-exceeded"; notify "drain-deadline-exceeded" "RUFU-1305: drain deadline exceeded."; exit 0 ;;
    5) log "merge-not-measured"; notify "merge-not-measured" "RUFU-1305: merge liveness not measured."; exit 0 ;;
    6) log "drain-not-monotonic"; notify "drain-not-monotonic" "RUFU-1305: live count rose between samples."; exit 0 ;;
    7) log "freeze-ownership-lost"; notify "freeze-ownership-lost" "RUFU-1305: freeze marker changed hands."; exit 0 ;;
    8) log "escape-proof-failed"; notify "escape-proof-failed" "RUFU-1305: narrower condition failed."; exit 0 ;;
  esac
}
```

Kód `1` (`merge-busy`) mapuje na EXISTUJÚCI refusal idiom skriptu (`log` + `notify` + `exit 0`).
Všetky ostatné kódy sú pomenované prípady, aby operátor vedel rozoznať zdravý dlhý merge od opusteného
riadku na prvý pohľad.

## 3. Preflight na hostiteľovi (operátor spustí raz)

```bash
# 1. psql klient je prítomný
command -v psql && echo "psql OK"

# 2. Terminálna lane vokabulár tejto dosky (done converted published — over grep v builtin workflow IR)
grep -h 'id:.*done\|id:.*converted\|id:.*published' \
  /home/schindler/git/Fusion/packages/core/src/workflows/builtin-*-workflow-ir.ts

# 3. Stavový adresár je zapisovateľný
mkdir -p /home/schindler/fusion-watchdogs/state && test -w /home/schindler/fusion-watchdogs/state && echo "state OK"

# 4. Syntax po vložení
bash -n /home/schindler/bin/fusion-prod-redeploy-on-landing.sh && echo SCRIPT-OK
```

## 4. Prahy s ich wall-clock významom (pri 3-minútovej kadencii)

| Premenná | Default | Wall-clock význam |
|---|---|---|
| `DW_ESCAPE_AFTER_REFUSALS` | 20 | ~60 minút (20 x 3 min tickov) |
| `DW_ESCAPE_AFTER_AGE_S` | 10800 | 3 hodiny od prvej odmietnutia |
| `DW_ESCAPE_SAMPLE_GAP_S` | 60 | medzera medzi dvoma odbermi užšej podmienky |
| `DW_DRAIN_INTERVAL_S` | 30 | kadenca drain odberov |
| `DW_DRAIN_DEADLINE_S` | 900 | strop drainu; musí byť najviac 2700 s poistky freezu |

K präku ktoréhokoľvek z oboch únikových prahov (`DW_ESCAPE_AFTER_REFUSALS` ALEBO `DW_ESCAPE_AFTER_AGE_S`)
stráž prepne na užšiu pozitívnu podmienku dôkazu — nikdy nepreskočí kontrolu.

## 5. Všetky kódy odmietnutia a rozhodnutia

| Kód | Čo znamená | Čo robiť |
|---|---|---|
| `merge-busy` (rc 1) | Pod oba prahy, živý count > 0 | Počkaj na ďalší tick; epizóda sa počíta |
| `merge-liveness-lib-missing` (rc 2) | Knižnica nie je zdrojovaná | Zdrojuj `. "$HOME/bin/lib/fusion-merge-liveness.sh"` |
| `freeze-lever-missing` (rc 3) | RUFU-1187 freeze block nie je zdrojovaný | Nainštaluj freeze block podľa INSTALL-RUFU-1187.md |
| `drain-deadline-exceeded` (rc 4) | Drain prekročil `DW_DRAIN_DEADLINE_S` | Pozri živé id v logu — zdravý dlhý merge vs opustený riadok |
| `merge-not-measured` (rc 5) | `MERGE_STATUS != measured` (jeden z uzavretých dôvodov) | `database-url-absent` / `psql-missing` / `psql-failed` / `unparsable-output` / `lane-vocabulary-unreadable` / `timeout` |
| `drain-not-monotonic` (rc 6) | Počet medzi odbermi STÚPAL | Menuje nové id — nie ďalšie čakanie |
| `freeze-ownership-lost` (rc 7) | Marker zmenil majiteľa počas drainu | Iný writer drží freeze; neruš ho |
| `escape-proof-failed` (rc 8) | Únik sa spustil, ale užšia podmienka zlyhala | Akumulovaný počet zostáva zachovaný |

## 6. Polia stavového súboru epizódy

Epizóda je súbor `window-episode-<REQUEST_ID>` v `DW_STATE_DIR`. Kľúč epizódy je **identita pending
požiadavky (`REQUEST_ID`)** — nikdy nie zoznam živých id (the episode key is the pending request
identity, never the live id list; RUFU-442: bound, ktorého kľúč sa každý tick mení, nie je bound).

| Pole | Význam |
|---|---|
| `REQUEST_ID` | Identita pending deploy požiadavky (kľúč epizódy) |
| `FIRST_REFUSAL_AT` | ISO instant prvej odmietnutia (základ veku) |
| `CONSECUTIVE_REFUSALS` | Počet po sebe idúcich odmietnutí |
| `LAST_LIVE_COUNT` | Posledný nameraný živý count |
| `LAST_DECIDING_PREDICATE` | Názov posledného rozhodujúceho predikátu |
| `LAST_UPDATE_AT` | ISO instant poslednej aktualizácie |

## 7. Overovacie príkazy

```bash
# Shim harness pre knižnicu (46 tvrdení, žiadna reálna DB)
bash docs/deploy/tests/run-merge-liveness-tests.sh

# Agregátny harness (všetky deploy bloky vrátane nových)
bash docs/deploy/tests/run-tests.sh

# Drift test: viazanie shell okien na engine konštanty
pnpm test:scripts -- scripts/__tests__/merge-liveness-drift.test.mjs

# Existujúci answer-grammar lockstep
pnpm test:scripts -- scripts/__tests__/deploy-handoff-replies.test.mjs
```

## 8. Rollback

Blok je additive: odoberieš `source` riadok knižnice, PART A bloku a PART B volanie — skript sa vráti k
dvojm odberom. Knižnica sama neprepisuje žiadny hostiteľský súbor.

## 9. Čo karta NEMÔŽE urobiť

Žiadna karta nemôže nainštalovať túto zmenu ani prečítať hostiteľský log. Inštalácia je v rukách
operátora; prvé odmietnutie po zmene a jeho počet sú opäť operátorovo meranie.
