<!--
FNXC:DeployHandoffEvidence 2026-12-20-13:20 (RUFU-1306 install map):
RUFU-1306 made the reply block compose its containment verdict from a predicate leaf that lives next
to the block. The leaf is a library, not a patch: nothing in this file installs anything by itself,
and the agent never writes to the deployer host — the operator copies the file. The block derives the
leaf path from its own location, so the destination is only correct when the leaf sits next to the
block it sources; a leaf installed somewhere else is invisible to it and every composition refuses
with predicate-unavailable.
-->

<!--
FNXC:DeployHandoffSeams 2026-12-20-14:56 (RUFU-1306 code review P0):
Mapa pôvodne dokumentovala len inštaláciu predikátového listu. Code review vyžadovala dva sejmy:
request strana (`fusion-deploy-debt-tick.sh`) a zatváracia strana
(`fusion-prod-redeploy-on-landing.sh` + wrapper, ktorý píše finálny záznam). Oba skripty sú mimo
worktree — agent ich nemôže prečítať (doslovné odmietnutie z Step 0 je citované v každom sejme),
preto kotvy **neboli premerané z hostiteľa** a operátor ich overí príkazmi uvedenými v každom sejme.
Zdrojom oboch sejmov sú záznamy D-0114L (slučka rovnosťou) a D-0114M (vyrobené SHA).
-->

# RUFU-1306 — inštalačná mapa (predikátový list tam, kde ho blok pýta)

## Čo to rieši

Od RUFU-1306 blok `docs/deploy/fusion-handoff-reply-fields-block.sh` necíti obsah targetu odhadom,
ale ho počíta predikátovým listom `docs/deploy/fusion-delivery-predicate.sh`
(`fdp_target_sha` / `fdp_target_from_main` / `fdp_contains`). List sa zdrojuje z jediného miesta
vedľa bloku — druhá kópia pravidla je presne to, čo spôsobilo D-0114. Ak list chýba, blok
**odmietne skladať odpoveď** s `dhr_refuse="predicate-unavailable"` (alebo figúra nesie
`obsahuje target: ABSENT:predicate-unavailable`), nikdy nevymyslí verdikt.

## 1. Kánonická cesta a cieľ na hostiteľovi

| | Cesta |
|---|---|
| Kánonický zdroj (worktree) | `docs/deploy/fusion-delivery-predicate.sh` |
| Cieľ na deployer hostiteľovi | `/home/schindler/bin/fusion-delivery-predicate.sh` |
| Blok, ktorý list zdrojuje | `/home/schindler/bin/fusion-handoff-reply-fields-block.sh` (prípadne worktree kópia) |

Blok si cestu k listu vypočíta z vlastného umiestnenia:

```bash
DHR_PREDICATE_LEAF="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}" )" && pwd)/fusion-delivery-predicate.sh"
. "$DHR_PREDICATE_LEAF"     # po inštalácii je to presne: source /home/schindler/bin/fusion-delivery-predicate.sh
```

Inštalácia je teda kopírovanie jedného súboru **operátorom**, vedľa bloku:

```bash
install -m 0644 /home/schindler/git/Fusion/docs/deploy/fusion-delivery-predicate.sh \
  /home/schindler/bin/fusion-delivery-predicate.sh
bash -n /home/schindler/bin/fusion-delivery-predicate.sh && echo LEAF-OK
```

Session, ktorá zdrojuje blok priamo z worktree (`docs/deploy/`), list nájde automatisky vedľa neho —
hostiteľská inštalácia je potrebná len pre hostiteľské skripty, ktoré blok zdrojú z `/home/schindler/bin/`.
Agent do `/home/schindler/bin` nikdy nepíše; inštaláciu robí operátor.

## 2. Kontrola po inštalácii

```bash
cd /home/schindler/git/Fusion
bash -n docs/deploy/fusion-delivery-predicate.sh && echo A-OK
shellcheck -x -s bash docs/deploy/fusion-delivery-predicate.sh && echo B-OK
bash docs/deploy/tests/delivery-predicate-run-tests.sh          # 29 tvrdení, 0 failov
node --test scripts/__tests__/deploy-handoff-replies.test.mjs
bash docs/deploy/tests/run-reply-fields-tests.sh
```

Potom meranie kanála — checker je verifikácia celej reťaze:

```bash
node scripts/check-deploy-handoff-replies.mjs
```

Report uvádza obe epochy: `epoch applied` (`ANSWER_FORMAT_EPOCH`, stráži pravidlá odpovedí) a
`rule epoch applied` (`TARGET_PREDICATE_EPOCH` = `2026-12-20T12:58:27Z`, stráži target pravidlá
`target-sha-not-40`, `target-comparison-equality`, `target-comparison-missing` a
`re-request-after-contained`), plus jednu počítaciu hodnotu na každé target pravidlo. Účinný prah
target pravidiel je neskorší z `--since` a `TARGET_PREDICATE_EPOCH`; záznamy pred ním sú história,
nie chyba.

## 3. Čo sa stane, keď list chýba

- `dhr_compose_reply_fields` / `dhr_compose_measured` odmietnu s `dhr_refuse="predicate-unavailable"`
  (prípadne `target-unresolvable`, keď target requestu nie je presne 40 hex znakov) a nevypíšu
  odpoveď s vymyslenými číslami.
- Ak sa odpoveď napriek tomu zloží, `prod HEAD:` figúra nesie `obsahuje target: ABSENT:predicate-unavailable`
  — pomenovaná absencia, ktorú checker v `DELIVERY_ABSENCE_CODES` prijíma.
- Chýbajúci list teda nikdy nevyrobí falošný `ANO` ani `NE`; vyrobí odmietnutie, ktoré sa dá opraviť
  inštaláciou.

## 4. Sejm A — request strana: `/home/schindler/bin/fusion-deploy-debt-tick.sh`

**Merané odmietnutie (Step 0, 2026-12-20T12:58:52Z), doslovne:**

```text
Read committed content by ref from inside the worktree instead (git show <ref>:<path>, git log <ref> -- <path>); for another task's artifacts use fn_task_document_read or fn_task_logs_read. Command targets a path outside the worktree boundary: "/home/schindler/bin/fusion-deploy-debt-tick.sh". Commands must run inside the worktree.
```

Agent z tohto worktree skript **nemôže prečítať**, preto kotvy nižšie **neboli premerané z
hostiteľa** — operátor ich overí sám príkazmi nižšie, pred akýmkoľvek vložením. Známy tvar
(INSTALL-RUFU-1187, merané 2026-11-28): skript má 193 riadkov a píše do kanála len záznam
`TICK -> DEPLOYER - REQUEST` s `action: DEPLOY`, deduplikuje podľa čítania `HANDOFF.md` pod
`flock` zámkom.

**Operátor overí kotvy pred vložením:**

```bash
grep -n "REQUEST\|target:\|flock\|HANDOFF" /home/schindler/bin/fusion-deploy-debt-tick.sh
wc -l /home/schindler/bin/fusion-deploy-debt-tick.sh
```

**Vložiteľný riadok (pred zápisom REQUESTu a pred dedup skenom):**

```bash
# RUFU-1306: target sa berie z oficálneho príkazu, nikdy z pamäte alebo zo skratky
. /home/schindler/bin/fusion-delivery-predicate.sh
TICK_TARGET="$(fdp_target_from_main /home/schindler/git/kb-worktrees/prod-deploy)" || {
  log "target-unresolvable: HEAD sa nedá prečítať ako 40 hex"; exit 0;
}
# dedup podľa vyriešeného 40-znakového SHA, nie podľa surového textu `target:` riadku
while IFS= read -r existing_target; do
  existing_sha="$(fdp_target_sha "$existing_target" 2>/dev/null)" || continue
  [ "$existing_sha" = "$TICK_TARGET" ] && { log "target uz je otvoreny"; exit 0; }
done < <(grep -E '^- target:' "$CHANNEL_FILE")
```

`log`, `CHANNEL_FILE` (premenná kanála) a presné miesto vloženia sú mená zo skriptu — operátor ich
nahradí skutočnými menami podľa `grep` výstupu vyššie; volania predikátových funkcií sa nemenia.
Tick tým prestane znovu otvárať target, pre ktorý už odpoveď tvrdila `ANO`
(`re-request-after-contained`), a nikdy nenapíše REQUEST so targetom, ktorý nie je presne 40 hex.

**Kontrola po vložení:**

```bash
bash -n /home/schindler/bin/fusion-deploy-debt-tick.sh && echo A-OK
DFZ_TICK_EXPIRY_ONLY=1 /home/schindler/bin/fusion-deploy-debt-tick.sh   # testovacie kolo nesmie zapísať REQUEST
```

## 5. Sejm B — zatváracia strana: `/home/schindler/bin/fusion-prod-redeploy-on-landing.sh` a wrapper, ktorý píše finálny záznam

**Merané odmietnutie (Step 0, 2026-12-20T12:58:52Z), doslovne:**

```text
Read committed content by ref from inside the worktree instead (git show <ref>:<path>, git log <ref> -- <path>); for another task's artifacts use fn_task_document_read or fn_task_logs_read. Command targets a path outside the worktree boundary: "/home/schindler/bin/fusion-prod-redeploy-on-landing.sh". Commands must run inside the worktree.
```

Rovnako ako pri sejme A kotvy **neboli premerané z hostiteľa** — operátor overí:

```bash
grep -n "DEPLOYED\|CLOSED\|target:\|merge-base\|rev-parse" /home/schindler/bin/fusion-prod-redeploy-on-landing.sh
wc -l /home/schindler/bin/fusion-prod-redeploy-on-landing.sh
```

Známy tvar (INSTALL-RUFU-1187): 878 riadkov; finálny záznam do kanála píše wrapper/deployer, nie
samotný skript — sejm sa preto týka oboch. Zatváracia predikát je `fdp_contains`: `ANO` zatvára
request s pomenovaným `lag`, `NE` pomenúva `lag N` chýbajúcich commitov, `UNRESOLVABLE` parkuje
request s kódom `target-unresolvable` a pozastavením pre človeka — nikdy retry.

**Vložiteľný riadok (zatváracia predikát pred finálnym záznamom):**

```bash
# RUFU-1306: doručenie sa meria obsahom targetu v produkcii, nie rovnosťou tipov
. /home/schindler/bin/fusion-delivery-predicate.sh
verdict="$(fdp_contains /home/schindler/git/kb-worktrees/prod-deploy "$REQUEST_TARGET")"
case "$verdict" in
  CONTAINS*)      # ANO: dodané - zatvor request, pomenuj lag
    ;;
  LAG*)           # NE: request ostáva otvorený, odpoveď pomenuje lag N chýbajúcich commitov
    ;;
  UNRESOLVABLE)   # target nie je git objekt: state REFUSED + target-unresolvable + pause pre človeka, nikdy retry
    ;;
  GIT-UNAVAILABLE) # meranie sa nedalo spustiť: odlož, nerob retry slučku
    ;;
esac
```

`$REQUEST_TARGET` je target z otvoreného REQUESTu v kanáli (presne 40 hex — inak `fdp_contains`
vráti `UNRESOLVABLE`, čo je správny verdikt, nie chyba vloženia).

**Kontrola po vložení:** `bash -n` na oboch skriptoch a jedno ručné meranie `fdp_contains` proti
produkčnému checkoutu operátorom (agent na produkciu nesiaha):

```bash
bash -n /home/schindler/bin/fusion-prod-redeploy-on-landing.sh && echo B-OK
. /home/schindler/bin/fusion-delivery-predicate.sh
fdp_contains /home/schindler/git/kb-worktrees/prod-deploy "$(fdp_target_from_main /home/schindler/git/kb-worktrees/prod-deploy)"   # očakávane: CONTAINS 0
```

## 6. Rollback

List je additive knižnica: odoberieš súbor z `/home/schindler/bin/` a blok prejde do režimu
`predicate-unavailable` — odpovede sa neskladajú s verdiktom, ale kanál a checker fungujú ďalej.
Sejmy A a B sú pridané riadky do hostiteľských skriptov: rollback je ich odstránenie (alebo revert
commitu, ktorým sa dostali do worktree). V oboch smeroch zostávajú záznamy pred
`TARGET_PREDICATE_EPOCH` históriou — revert ich nemení a neosire.
