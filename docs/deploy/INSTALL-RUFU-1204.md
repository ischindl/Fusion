<!--
FNXC:DeployHandoffEvidence 2026-11-29-16:33 (RUFU-1204 install map):
RUFU-1187's map shipped insertion rules written against a host file its own worktree could not open,
so the anchors it named were unverifiable from inside the card. This card had the same boundary, so
every anchor here was re-measured from the live host at 2026-11-29T16:2xZ with read-only commands
before it was written, and each one names the command that proves it. Host scripts belong to the
operator; nothing in this file installs anything by itself. Section 5 records the two host anchors
that were measured and REJECTED with the reason, because a map that lists only the surviving anchor
hides the fact that the obvious places were tried first.
-->

# RUFU-1204 — inštalačná mapa (reply fields tam, kde ich pýta protokoly)

## Čo to rieši

`docs/deploy-handoff.md` žiada od každej DEPLOY odpovede dve veci: blok `measured:` a `- freeze:`
s oboma hranicami. Žiadny writer ich nikdy nepísal. Kanál to vydrží — a presne preto sa protokol
tichý mení na dekoráciu: kanál mal 282 záznamov, z toho 68 odpovedí, a `withFreeze = 0`.

## 0. Kto dnes píše odpovede (merané 2026-11-29T16:2xZ)

```bash
grep -ln "DEPLOYER -> CEO" /home/schindler/bin/*            # => fusion-prod-redeploy-on-landing.sh
sed -n '205,211p' /home/schindler/bin/fusion-prod-redeploy-on-landing.sh
ls /home/schindler/bin/handoff*                             # => neexistuje
ls -d /home/schindler/fusion-watchdogs/deploy-freeze/       # => neexistuje
```

Meraný výsledok, ktorý mení tvar inštalácie:

1. **Skripty odpovede nepíšú.** Jediný channel-write v `~/bin` je `NEEDS-AGENT` záznam na riadkoch
   205 – 211 a ten má `- state: OPEN-AGENT`, teda nie je odpoveď a nemá nárok na `freeze:` hranice.
2. **`handoff-deploy.sh` neexistuje**, hoci ho wrapper menuje v `notify` texte na riadku 552.
   Odpoveď `D-…R` teda nepíše skript, ale **deployer session** (karta), ktorá appenduje podľa guide.
3. **`deploy-freeze/` neexistuje** — RUFU-1187 bloky nie sú nainštalované
   (`grep -c "dfz_\|DFZ_" /home/schindler/bin/fusion-prod-redeploy-on-landing.sh` = 0). Marker dnes
   nikto nepíše, teda ZDROJ 3 je bez odpovede a **ZDROJ 1 je jediné miesto, kde hranice vzniknú**.

Dôsledok: blok sa neinštaluje do hostiteľského skriptu, ale **zdrojuje sa v session, ktorá odpoveď
píše**. Je to knižnica, nie patch.

## 1. Inštalácia pre deployera (karta / človek, čo píše odpoveď)

```bash
source /home/schindler/git/Fusion/docs/deploy/fusion-handoff-reply-fields-block.sh
bash -n /home/schindler/git/Fusion/docs/deploy/fusion-handoff-reply-fields-block.sh && echo BLOCK-OK
```

Od RUFU-1306 blok zdrojuje aj predikátový list `fusion-delivery-predicate.sh` z vlastného adresára;
bez neho odmietne skladať odpoveď s `predicate-unavailable`. Inštalačná mapa pre ten list je
`docs/deploy/INSTALL-RUFU-1306.md`: session z worktree ho blok nájde automatisky vedľa seba, a pre
hostiteľské skripty v `/home/schindler/bin/` ho operátor nainštaluje podľa tej mapy.

Poradie volaní je súčasťou kontraktu, nie detail:

```bash
dhr_record_freeze_instant D-0007 written        # 1) hneď po zápise enginePaused=true (ZDROJ 1)
# 2) build + health + restart — tvoja existujúca práca, blok ju neposkytuje
dhr_record_freeze_instant D-0007 cleared        # 3) hneď po zápise enginePaused=false
if out="$(dhr_compose_reply_fields D-0007)"; then eval "$out"; else eval "$out" || true; fi
{ printf '\n## D-0007R - %s - DEPLOYER -> CEO - DEPLOYED\n' "$(dhr_utc)"
  printf -- '- state: CLOSED\n'
  printf -- '- action: DEPLOY\n'
  printf -- '- target: %s\n' "$MAIN_TIP"
  printf '%s\n' "$DHR_FREEZE_LINE"
  [ -n "$DHR_FREEZE_EVIDENCE_LINE" ] && printf '%s\n' "$DHR_FREEZE_EVIDENCE_LINE"
  printf '%s\n' "$DHR_MEASURED_BLOCK"
} | flock "$DHT_CHANNEL/.lock" -c "cat >> $DHT_CHANNEL/HANDOFF.md"
```

Tri veci, ktoré sa nesmú pokaziť:

- `written`/`cleared` sú okamihy **zápisu do nastavení**, nie okamihy efektu. Zaznamenáva ich ten
  istý proces, čo okno otvára a zatvára — to je celá myšlienka ZDROJA 1.
- `dhr_compose_reply_fields` berie id **REQUESTu** (`D-0007`); odpoveď má id `D-0007R`. Bez
  existujúceho REQUESTu v kanale vráti `dhr_refuse="record-not-found"` a nevypíše nič.
- Ak je claim starší ako `DHT_RECORD_TTL_S` (default 86400 s), vráti `dhr_refuse="claim-expired"`.
  Vtedy odpoveď buď vôbec nenapíšeš (`NEEDS-AGENT`), alebo ju napíšeš s tým istým kódom na oboch
  hraniciach aj na všetkých šiestich figúrach (`ABSENT:claim-expired`) — checker požaduje menovitú
  figúru, pretože zanedbaná figúra je ticho a ticho nie je odmietnutie. Kódy odmietnutia sú
  deklarované v `FREEZE_ABSENCE_CODES`, vlastný kód si writer nevynachádza.

Ak freeze neprebehol v tvojej session (okno drží niekto iný), obe volania vynechaj. Blok si siahol
na dôkazový riadok stráže (ZDROJ 2) a na marker (ZDROJ 3); ak nezodpovedal ani jeden, odpoveď
nesklzne do ticha — napíše `ABSENT:marker-missing` a companion riadok
`- freeze-absence-evidence:`, ktorý povie, skade si siahol a prečo to mlčalo.

## 2. Premenné, ktoré si blok berie od hostiteľa

| Premenná | Default | Prečo je to premenná |
|---|---|---|
| `DHT_HANDOFF_CHANNEL` | `$HOME/git/Fusion/.fusion/deploy-handoff` | adresár kanála; test si ho presmeruje na kópiu |
| `DHT_HANDOFF_STATE_DIR` | `$DHT_HANDOFF_CHANNEL/record-state` | TTL claimy a per-record stav; nikdy nededí watchdog state dir |
| `DEPLOY_MAIN_REPO` | `$HOME/git/Fusion` | main checkout, kde sa meria `prod HEAD` a artifact |
| `DHT_BIN_JS` | `packages/cli/dist/bin.js` | artifact relativne k `DEPLOY_MAIN_REPO`, ktorého mtime sa meria |
| `DHT_ENGINE_UNIT` | `fusion-engine.service` | unit, ktorého `MainPID` a `ExecMainStartTimestamp` sa meria (RUFU-1300: skôr tu bol `ActiveEnterTimestamp` — to je aktivácia unitu, nie štart procesu, a svedectvo o čerstvosti buildu sa vzťahuje na proces) |
| `DHT_SYSTEMCTL_SCOPE` | `user` | ktorý manager unit vlastní (RUFU-1300). `systemctl show` bez scope sa pýta systémového manažéra, ktorý o user unite odpovie `MainPID=0` s prázdnym časom a nodrou 0. Nemenovaná hodnota je odmietnutie `ABSENT:scope-unknown:<hodnota>` bez dotazu, nikdy nie default. |
| `DHT_BOARD_PORT` | `4040` | port, ktorý má board držať; kontrola sa viaže na `127.0.0.1:<port>` |
| `DEPLOY_FREEZE_CURL_MAX_TIME` | `10` | strop health odberu |
| `DEPLOY_FREEZE_STATE` | `/home/schindler/fusion-watchdogs/deploy-freeze/state` | ZDROJ 3 marker; dnes neexistuje |
| `DHT_FREEZE_EVIDENCE` | `/home/schindler/fusion-watchdogs/deploy-freeze/watchdog.log` | ZDROJ 2; medzerou oddelený zoznam súborov |
| `DHT_FREEZE_JOURNAL_UNIT` | prázdne | journal unit pre ZDROJ 2, ak dôkaz nejde do súboru |
| `DEPLOY_FREEZE_WRITER` | `redeploy-on-landing` | identita, ktorej marker tento beh smie veriť |
| `FREEZE_TTL_S` | `2700` | viazanie poistky; nad neho musí byť `stale=yes` |
| `DHT_RECORD_TTL_S` | `86400` | claim starší ako toto = odmietnutie, nie odpoveď |
| `DHT_LOCK_WAIT_S` / `DHT_LOCK_STALE_S` | `10` / `120` | ako dlho čakať na `.lock` a kedy je lock starý |

Rúcky `deploy-debt/` a `deploy-request/` blok nepoužíva a nesmie použiť — dedup ticku a per-card
stav stráže sú iné stopy; zmiešaním stavu by deployer odpisoval cudzie claimy.

## 3. Kontrola po inštalácii (pred akýmkoľvek kolom)

```bash
cd /home/schindler/git/Fusion
bash -n docs/deploy/fusion-handoff-reply-fields-block.sh && echo A-OK
shellcheck -x -s bash docs/deploy/fusion-handoff-reply-fields-block.sh && echo B-OK
node --test scripts/__tests__/deploy-handoff-replies.test.mjs          # 36 testov, 0 failov
bash docs/deploy/tests/reply-fields-run-tests.sh                       # 63 tvrdení, :4040 neviaže
```

Potom dve merania kanála, ktoré patria do seba a nesmú sa zamieňať:

```bash
node scripts/check-deploy-handoff-replies.mjs
```

Očakávaný exit `0` a veta `OK, but nothing was judged: no answer has been written since
2026-11-29T16:04:14Z`. Zelená tu nie je verdikt o writeroch — je to veta, že od epochy ešte nikto
neodpovedal. Keď odpovie prvýkrát, táto veta zmizí a ostane `OK (N answer(s) since …)`.

```bash
node scripts/check-deploy-handoff-replies.mjs --since 2026-11-23T00:00:00Z
```

Očakávaný exit `1` a **176** nálezov v 68 odpovediach (merané 2026-11-29T16:2xZ): 82 figúry, 67 bez
`freeze:`, 18 bez celého `measured:` bloku, 8 nečitateľných hlavičiek, 1 nedátovaný záznam. Toto je
historické sklonenie, nie drift nového writera.

## 4. Runbook (otázka → príkaz → ako čítať)

| Otázka | Príkaz | Čítanie |
|---|---|---|
| Je kanál čestný? | `node scripts/check-deploy-handoff-replies.mjs` | exit 0 = žiadny nález po epoke; exit 1 vypíše `súbor#id pravidlo - detail` |
| Prečo táto odpoveď nemá hranice? | `grep -B2 -A8 'freeze-absence-evidence' <kanál>` | companion riadok menuje S1/S2/S3 a dôvod, prečo mlčali |
| Kto odpovedal? | `grep -A3 'freeze:' <kanál>` | `- freeze: … via=enginePaused-settings` (wrapper) alebo `via=expiry-tick` (poistka) |
| Je okno stále otvorené? | `… --json` a pozri `cleared` | `cleared=NONE` + `age=<s>`; nad 2700 s musí byť `stale=yes`, inak je to nález `stale-flag` |
| Niečo zmazalo marker? | nález s `not-this-writer` | marker patrí inému writerovi (pozri `FREEZE_WRITER` v markery); odpoveď si ho nesmie privlastniť |
| Chýbajú odpovede po rotácii? | bez argumentu | checker sám číta všetky `HANDOFF*`, rotácia nič neskrýje |
| Vidím aj záznamy, ktoré neviem prečítať? | súčtový riadok | `nečitateľných hlavičiek` a `nedátovaných` sú počítané; ak sa nedajú dátovať ani radením, sú to errors, nie ticho |
| Prvé kolo po inštalácii bez zásahu do ostrého kanála | `DHT_HANDOFF_CHANNEL=/tmp/dh DEPLOY_MAIN_REPO=$PWD` a zdrojový snippet z § 1, potom `node scripts/check-deploy-handoff-replies.mjs /tmp/dh` | musí byť exit 0; overíš tak tvar odpovede, ktorá ešte nevstúpila do kanála |

## 5. Dva kotvy, ktoré boli zvážené a zamietnuté

1. **`fusion-prod-redeploy-on-landing.sh:205–211` (NEEDS-AGENT append).** Vyzerá to byť správne — je
   to jediné miesto v hostiteľovi, ktoré vôbec píše do kanála. Zamietnuté: jeho záznam má
   `- state: OPEN-AGENT`, čo nie je odpoveď, a blok by na ňom viedol `freeze:` hranice pre okno,
   ktoré táto pass nikdy nezmrazila. Výsledkom by bol **klamlivý green**: checker by videl pole aj
   meno writera, ktorý o okne nič nevie. Kotva je pripravená na budúcu integráciu (až po RUFU-1187),
   dnes na ňu blok nepatrí.
2. **`fusion-deploy-debt-tick.sh`.** Tiež píše do kanála, ale je to REQUEST strana
   (`CEO -> DEPLOYER`) a najmä: tick je **owner freeze expiry**. Nechať ho, aby zároveň autoroval
   DEPLOY odpoveď, by dalo claim aj verdikt do jednej lane — presne to RUFU-1187 rozdeľuje, aby
   expirácia nemohla sama sebe vystaviť dôkaz.

Zamietnuté boli aj dva **tvary**, nie miesta — stoja tu, lebo prvý sa v kanáli už raz objavil:

- Tvar so stredovou bodkou z `HANDOFF-2026-11.md:200` (`written: ŽIADNY · cleared: ŽIADNY ·
  dôvod: …`) nie je gramatika: nemá kľúče, nemá ISO hranice, a preto ho nikto nečíta. Guide ho
  menovite zakazuje.
- `- via-src=<source>` ako siedmy kľúč na riadku `freeze:`. Prvý beh testov ho refusol — guide
  definuje presne šesť kľúčov a checker nepripúšťa nedeklarovaný. Pôvod dôkazu patrí na companion
  riadok `freeze-absence-evidence:`, kde je aj časová známka merania.

## 6. Rollback

Blok je additive: odoberieš `source` riadok a volania z deployer postupu a kanál sa správa ako
predtým. Blok sám neprepisuje žiadny hostiteľský súbor a ničomu nekazí null — odpovede bez
`freeze:` boli doteraz nečitateľné a sú nimi aj naďalej, takže žiadny consumer neodkazoval na pole,
ktoré by tu zrazu nebolo.

Ak chceme poistku a marker (a tým aj ZDROJ 2/3 funkčné), to je RUFU-1187: jej mapou je
`docs/deploy/INSTALL-RUFU-1187.md`. Bez nej táto karta funguje len cez ZDROJ 1, čo je honestné, ale
neznamená to, že hranice vzniknú samy — deployer ich musí zaznamenať.
