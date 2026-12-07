<!--
FNXC:DeployWindowFreeze 2026-11-28-09:51 (RUFU-1187 install map):
The RUFU-1187 deliverable is two insert blocks, and the card parked them because its own worktree
boundary refused to read /home/schindler/bin — so the blocks shipped with insertion rules written
against a file nobody in that session could open. This map supplies the missing half: the anchors read
off the real scripts, with the measured line numbers, the name-collision check, and the refusal shape
the wrapper actually uses. It is a snapshot of host state (re-verify the grep anchors before trusting a
line number), not a contract. Nothing here installs anything: host scripts belong to the operator.
-->

# RUFU-1187 — inštalačná mapa (deploy-window freeze)

Stav vetvy: 4 commity (`f936ce0904`, `da4d92adb1`, `05a7b93778`, `39f641a589`) na `fusion/rufu-1187`,
`git rev-list --count fusion/rufu-1187 --not main` = 4. Na `main` z toho nie je nič.

```bash
cd /home/schindler/git/Fusion
git merge --squash fusion/rufu-1187   # alebo `wt merge`, ak chceš zachovať commity
git commit -m "docs(RUFU-1187): deploy-window freeze blocks, tests, and protocol rewrite"
```

Ak nechceš landovať pred inštaláciou, bloky si vytiahneš aj bez checkoutu:

```bash
git show fusion/rufu-1187:docs/deploy/fusion-prod-redeploy-freeze-block.sh > /tmp/parta.sh
git show fusion/rufu-1187:docs/deploy/fusion-deploy-debt-freeze-expiry-block.sh > /tmp/poistka.sh
```

## 0. Kontrola pred zásahom (merané 2026-11-28T09:4xZ)

Obe skripty sú zatiaľ bez freeze: `grep -cE "DFZ_|freeze_|dfz_" fusion-prod-redeploy-on-landing.sh` = 0,
`grep -cE "DFZ_|dfzt_" fusion-deploy-debt-tick.sh` = 0, v oboch je `trap` = 0 výskytov → vložený
exit-trap neprepíše existujúci. Adresár `~/fusion-watchdogs/deploy-freeze/` neexistuje.

Živú hodnotu `enginePaused` si prečítaj sám (agent jej token nedostane):

```bash
TOKEN=$(python3 -c "import json,os;print(json.load(open(os.path.expanduser('~/.fusion/settings.json'))).get('daemonToken',''))")
curl -s --max-time 10 -H "Authorization: Bearer $TOKEN" http://127.0.0.1:4040/api/settings | tr ',' '\n' | grep -i enginePaused
```

Je-li `true` bez markeru, je to tvoje ručné zmrazenie a poistka ho nesmie siahnuť — odpusť ho rukou.

## 1. `/home/schindler/bin/fusion-prod-redeploy-on-landing.sh` (878 riadkov)

### PART A — definície + release trap

Vlož **hneď za riadok 63** (definícia `log()`; istota je akékoľvek miesto pod
`export PATH`/`export HOME` na r. 57–58 a nad prvým `exit`). Kópíruj riadky **1 – 387** bloku, teda
vrátane riadku

```bash
trap 'dfz_rc=$?; freeze_release || true; exit "$dfz_rc"' EXIT
```

a **bez** záverečného komentára PART B (r. 389 – 407). Hneď pred blok pridaj jeden riadok, aby
dôkazové `freeze:` riadky boli v tom istom logu, ktoré už čítaš:

```bash
DEPLOY_FREEZE_LOG="$STATE_DIR/watchdog-log.txt"; export DEPLOY_FREEZE_LOG   # default je samostatný súbor v deploy-freeze/
```

Premenné, ktoré si PART A berie zo skriptu, v ňom už existujú: `API` (r. 54), `STATE_DIR` (r. 39),
`HOME` (r. 58). Token si blok číta sám z `~/.fusion/settings.json` (rúcka `file`), čo je ten istý
zdroj ako `TOKEN=` na r. 55 — pod systemd timerom je čitateľný.

### PART B — ten jeden riadok pred strážou

Vlož **hneď pred riadok 361**:

```bash
M1=$(merging_now); sleep 60; M2=$(merging_now)
```

Je to jediné miesto, ktoré spĺňa obe podmienky bloku: je pod všetkými idle early-exitmi
(r. 134, 145 „already deployed“, 179/187 „prod already at main tip“), až po zdieľanom zámku
(`DEPLOY_LOCK`, r. 158–163) a pred oboma 60 s odbermi. Refusal tvar je totožný s `merge-busy`
ramenom na r. 391–395 (`log` + `notify` + `exit 0`), takže blok nepridáva žiadny nový exit code:

```bash
freeze_acquire || { log "freeze-write-failed — okno nie je zmrazené, nespúšťam aktiváciu"; notify "freeze-write-failed" "RUFU-1187: enginePaused write failed for $TASK_ID; redeploy withheld this pass, nothing built or restarted."; exit 0; }
```

## 2. `/home/schindler/bin/fusion-deploy-debt-tick.sh` (193 riadkov)

Vlož **celých 300 riadkov** bloku **medzi riadok 46 a 48**, teda za definíciu `log()` a pred
`# --- precondition ---`. Hneď pred neho:

```bash
DEPLOY_FREEZE_TICK_LOG="$STATE_DIR/tick-log.txt"; export DEPLOY_FREEZE_TICK_LOG   # inak idú riadky len do journalu
```

**Kotva nie je ľubovoľná, je to nositeľ:** precondition na r. 49 – 56 končí kôlo skôr, než sa dostane
k dlhu — `exit 2` pri chýbajúcom `HANDOFF.md` a najmä `exit 0` na r. 56, keď je `prod == main`. Vložené
za tieto riadky by poistka neběžala práve v tých kôlach, kedy je marker najčastejšie sám na svete
(deployer zahynul a prod sa od tej doby nepohnul). Predpoklady bloku (`API` r. 24, `TOKEN` r. 25,
`STATE_DIR` r. 23) sú v tom momente už definované.

## 3. Okamžitá kontrola po vložení (pred akýmkoľvek kôlom)

```bash
bash -n /home/schindler/bin/fusion-prod-redeploy-on-landing.sh && echo A-OK
bash -n /home/schindler/bin/fusion-deploy-debt-tick.sh        && echo B-OK
```

`bash -n` nie je formalita: tento skript sa už dvakrát pokazil syntaxou pod timerom
(`FNXC:ShellCommentDiscipline 2026-11-23-07:55`).

Prvé kôlo ticku bez `.tmp` na production:

```bash
DFZ_TICK_EXPIRY_ONLY=1 API=http://127.0.0.1:1 \
  DEPLOY_FREEZE_STATE=/tmp/fz/state DEPLOY_FREEZE_TICK_LOG=/tmp/fz/tick.log \
  DEPLOY_FREEZE_NOTIFY_STAMP=/tmp/fz/stamp \
  /home/schindler/bin/fusion-deploy-debt-tick.sh
```

Bez markeru musí byť výstup ticho a `/tmp/fz` neexistovať; s markerom starším ako 2700 s musí napísať
riadok `freeze-expiry:` a pri nedostupnom API nechať marker na mieste (žiadny zápis do nastavení,
`exit 0` vďaka `DFZ_TICK_EXPIRY_ONLY`, teda žiadny REQUEST do channelu).

Kompletný testovací komplet proti stubu (125 tvrdení, viaže na 127.0.0.1 s prideleným portom,
`:4040` nebinduje): `bash docs/deploy/tests/run-tests.sh`.

## 4. Dôkaz prvého reálneho kôla a zatvorenie karty

```bash
marker=$(node scripts/prod-redeploy-marker.mjs --resolve | sed -n 's/^resolved_marker=//p')
grep -h "freeze:" "$(dirname "$marker")/watchdog-log.txt" | tail -5
ls -l ~/fusion-watchdogs/deploy-freeze/    # marker musí byť preč
journalctl --user -u fusion-prod-redeploy-watchdog.service --since "-2h" | grep freeze:
```

<!--
FNXC:DeployActivationPath 2026-12-06-19:12:
Prvy riadok tohto bloku kedy cital watchdog-log v surodeneckom adresari karty, ktora sa nespustala -
`rufu-1008-prod-redeploy`. Adresar existoval, vyzeral ako adresar straze a nebol prazdny, lenze jedina
nainstalovana unitka bezi s `Environment=TASK_ID=RUFU-684` a cita ten druhy. Prave touto zamennou cestou
sa 2026-12-06 overoval aktivacny poziadavok, ktory nikto necital (RUFU-1380), preto si teraz adresar
pyta od nastroja, ktory sa opytal manaazera, a nie od ruky, ktora si ho zapamatala. Mrtvy adresar sa
tymto krokom nemaze - zostava na disku ako dokaz, ze trieda existuje.
-->

Riadok musí mať obidve hranice (`written … cleared … trvanie …`). `cleared NONE - poistka ticku` nie je
zlyhanie stráže, ale znamena, ze marker drží poistku a uvolní ho najbližšie kôlo ticku.

Karta `RUFU-1187` je zaparkovaná `OPERATOR_CLOSE_REQUIRED`; jediné dvere sú **Retry na Blocked paneli**.
Priamy presun do `done` ti refusne complete-column gate-evidence guard (RUFU-406): karta má enabled
`plan-review` (passed, APPROVE_WITH_NOTES), `code-review` a `post-merge-verification`, ale
`code-review` nemá ani jeden riadok — Retry teda karte vráti chýbajúci verdikt a až potom ide do
terminálnej lane.

## 5. Prečo existujúce checkpointy poistku nenahradia (merané v zdroji 2026-11-28T10:0xZ)

Tri mechanizmy kryjú inú poruchu, než je zamrznutý engine:

1. `engine_unbury()` (r. 464, volané na aktivačnej ceste z r. 703 a 771) rieši **mŕtvu unitku**:
   `is-active != active` a `failed`/`start-limit-hit` + voľný claim → `reset-failed` + `start`.
   Nastavenie nedotýka. Zamrznutý engine je pritom `active` a `/api/health` odpovie `ok`.
2. Po-deploy dôkazová slučka (40 × 20 s, `exit 8` pri nepreukázanej pripravenosti) tvrdí len
   `"status":"ok"` z `/api/health`. `enginePaused` v health payloade **nie je** – odpovedá ho
   `GET /api/executor/stats` (`packages/dashboard/src/routes.ts:1400`, :1419). Dôkaz deployu je teda
   nad zamrznutým enginom green by construction.
3. Auto-unpause má len `globalPause` (`packages/engine/src/self-healing.ts:4105`), a aj tam nie pri
   `globalPauseReason: "manual"`. `enginePaused` nikde automaticky na `false` nepísa:
   čítajú ho (`scheduler.ts:2811`, `merge/group-merge-coordinator.ts`, `executor/run-implementation.ts:1556`
   a :1572 a :3703, `executor/route-retryable-remediation.ts:44`), zapisujú ho len boot flagy
   `--paused` (`cli/src/commands/serve.ts:556` a :736, `daemon.ts:699`, `desktop.ts:56`) a resume plochy
   (`cli/src/commands/dashboard.ts:987` a :1009). Productná unitka flag nemá
   (`ExecStart=… serve --port 4041 --host 0.0.0.0`).

Navýše, a to je dôvod, preci marker nie je duplicita: kým je `enginePaused` true,
`runStartupRecovery()` vôbec nebeží (`self-healing.ts:3618`). Freeze, ktorý prezil restart, teda
nevypína len merge – vypína aj záchrany stranded kariet. Jediné, čo ho dnes nepriamo hlási, je
`fusion-deploy-debt.timer`: prod ostane pozadu a tick podá REQUEST, ale to je hodiny po udalosti
a nikto z neho nepíše `enginePaused false`.
