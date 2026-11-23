# Deploy handoff: koordinujuca strana (CEO) <-> deployer pi agent

<!--
FNXC:DeployHandoff 2026-11-22-23:38:
Operator asked for a durable conversation between the coordinating agent (CEO) and the deployer pi
agent: "it is landed, now deploy it" has to be written down where both sides read it, not live in a
chat transcript nobody reopens. The channel is a file because the two agents share a filesystem but
not a conversation, and because a deploy promise is exactly the kind that dies when it is only spoken.
Requirements encoded here: (1) a request names a landed commit and its proof, never a lane state --
a card in `done` with an unreachable sha is not landed work; (2) the deployer answers with measured
production state, never with the word "done"; (3) neither side publishes a release or pushes to a
remote through this channel; (4) the agent whose own process the deploy would kill is not allowed to
run the deploy, so the loop only closes when the writer is a separate process.
-->

## Prečo tento súbor existuje (merané, nie domnienka)

- Deploy tu nie je `pnpm release`. Lokálna produkcia beží z worktree
  `/home/schindler/git/kb-worktrees/prod-deploy` (oddelenej HEAD, nie vetvy). Dashboard drží `:4040`,
  engine je samostatný `fusion-engine.service` (`fn serve`, `:4041`). Nič z toho sa samo neposunie na
  tip `main`; `main` bol 2026-11-22 o 1303 commitov pred `origin/main` a to je zámer, nie dlh.
- Agentová session je potomok procesu, ktorý deploy zabíja. Merané 2026-11-22T23:37Z:
  `bash` pid 3792940 -> ppid 3639471 = listener na `:4040`. Kto sedí v doske, nemôže urobiť kroky po
  restarte, lebo jeho vlastný proces je predmetom restartu. Preto samostatný deployer.
- Deterministický vykonávateľ deployu už existuje a netreba ho písať znova:
  `/home/schindler/bin/fusion-prod-redeploy-on-landing.sh`. Tento kanál ho nenahrádza - rozhoduje o tom,
  *kedy* sa spustí, a zaznamená, že sa spustil.

## Kde sa píše

| Vec | Cesta |
| --- | --- |
| Komunikačný súbor (append-only log) | `/home/schindler/git/Fusion/.fusion/deploy-handoff/HANDOFF.md` |
| Zamykací súbor pre zápis | `/home/schindler/git/Fusion/.fusion/deploy-handoff/.lock` |
| Detektor dlhu (píše REQUEST, nikdy nenasadzuje) | `/home/schindler/bin/fusion-deploy-debt-tick.sh` + timer `fusion-deploy-debt.timer` (15 min) |
| Stav watchdogu (číta sa, nezapísa sa z tohto kanála) | `/home/schindler/fusion-watchdogs/<karta>-prod-redeploy/state` |
| Stav detektora (dedup poznámky, log) | `/home/schindler/fusion-watchdogs/deploy-debt/` |

Log je zámerne mimo gitu (`.fusion/` je gitignored). Sledovaný log by (a) spôsobil konflikt dvoch
checkoutov nad jedným súborom, (b) porušil guard "prod worktree nemá sledované zmeny", ktorý deploy
potrebuje, a (c) urobil z každého záznamu commit. Trvalá je len táto príručka; záznamy bežia.

## Formát záznamu

Záznam je `##` blok. ID je `D-` a číslo (max nájdené + 1).

```
## D-0007 - 2026-11-23T10:15:00Z - CEO -> DEPLOYER - REQUEST
- state: OPEN | CLAIMED | DEPLOYED | REFUSED | CLOSED | SUPERSEDED
- action: DEPLOY | MEASURE-ONLY | RETARGET-WATCHDOG
- target: main@<12-znakovy sha> - <predmet commitu>
- proof: <ako je dokazany landing: merge_details.commitSha | git merge-base --is-ancestor>
- why: <jedna veta: ake riziko zostava vonku, kym to nie je nasadene>
- verify: <co presne sa ma po deployi odmerat>
- body: <volitelne, najviac 5 riadkov>
```

Odpoveď má rovnaké ID s príponou `R` a povinne obsahuje blok `measured:`; bez neho nie je odpoveďou.
Pokial išlo o DEPLOY, odpoveď nesie aj riadok `freeze:` s oboma hranicami zmrazenia (pozri sekciu
o freeze okna) - bez neho nie je odpoveďou ani DEPLOY, lebo zamrznutý engine bez vlastníka vyzerá
z produkcie rovnako ako engine, ktorý práve nič nedelá.

```
## D-0007R - 2026-11-23T10:31:00Z - DEPLOYER -> CEO - DEPLOYED
- freeze: written <ISO>, cleared <ISO>, duration <s>, via PUT /api/settings enginePaused, cleared: NONE - poistka ticku
- measured:
  - prod HEAD: <sha> (zhoda s targetom: ANO/NE)
  - build: packages/cli/dist/bin.js mtime <ISO>, engine MainPID <pid> start <ISO>
  - board: :4040 pid <pid>, etime <...>, /api/health <status ok>, engine available <true/false>, version <...>
  - gate: merge-in-flight <pocet>, tracked dirt <pocet>, volne GB <pocet>
- script: <kde a ako sa deploy pustil, exit code>
- notes: <co sa líšilo od očakávania>
```

## Pravidlá zápisu (záväzné pre obe strany)

1. **Len pridávať na koniec.** Existujúci záznam sa nemaže ani neprepisuje. Oprava je nový záznam,
   ktorý menuje ID, ktoré opravuje. Retrakcia nie je tichý edit.
2. **ID sa priradí a zápis sa urobí v jednom `flock` úkone.** Pod zámkom sa musí súbor aj prečítať (kvôli
   maximálnemu ID a kvôli dedupu), inak si dvaja writerovia vygenerujú to isté ID. Po zápise musí writer
   súbor znova prečítať a overí, že záznam je na disku. Záznam, ktorý nebol po zápise prečítaný, nebol
   napísaný.
3. **Časové pečiatky z `date -u`**, vždy UTC, vždy formát `YYYY-MM-DDTHH:MM:SSZ`.
4. **Každé tvrdenie o produkcii nesie nameraný podklad** (cesta, príkaz, výstup). SHA z pamäti nie je
   podklad. `rev-parse HEAD` v nesprávnom worktree je klamlivý read, nie dôkaz vlastníctva.
5. **Rotácia:** keď súbor prerastie 400 riadky, deployer presunie najstaršie záznamy do
   `HANDOFF-archive-YYYYMM.md` v rovnakom adresári a nechá protokol plus posledných 20 záznamov.
   Protokol sa nemaže nikdy.
6. **Jeden záznam = jedno rozhodnutie.** Žiadne zlučovanie požiadaviek do jednej položky, aby sa dalo
   povedať "toto je nasadené a toto ešte nie".
7. **Zápis sa robí citovaným heredoc-om (`<<'EOF'`) alebo nástrojom, ktorý nespúšťa príkazy.** Záznamy
   tohto kanála bežne obsahujú text v backtickoch a necitovaný heredoc z nich urobí vykonaný príkaz: stalo
   sa to `2026-11-23T00:03:07Z` a dva záznamy tým boli zničené (D-0004). Vedľajší produkt tej chyby je
   dôkaz sama o sebe - do záznamu sa vylepil celý príkaz autora, pretože `pgrep -fa 'worktrees/.ai-merge'`
   si nájde vlastný príkaz. Životná vzorka procesov je `ps -eo cmd | grep -c '[w]orktrees/[.][a]i-merge'`.

## Pred deployom: guardy, ktoré sa nesmú obísť

Watchdog ich merí sám; deployer ich číta ako REFUSED, nie ako nepríjemnosť:

- **Dôkaz landingu:** `merge_details.commitSha` karty existuje ako commit A je ancestorom `main`. Karta
  v `done` s nedosiahnuteľným sha nie je nasaditeľná práca. Ak bola karta squash-landovaná ručne a pole
  nemá, deployer **neimprovizuje** a nesiahne po cudzom one-shot skripte - napíše `REFUSED` s dôvodom
  `landing-proof-absent` a rozhodnutie necháva operátorovi.
- **Merge in-flight** sa meria dvakrát v 60 s rozostupe a počíta aj `workflow_work_items` so state
  `running` na merge nodoch, nielen status karty. Toto meranie platí aj po zavedení freeze — freeze
  neukončuje merge, ktorý už beží, len znemožňuje začať nový (pozri nasledujúcu sekciu).
- **Prod worktree bez sledovaných zmien.** Nesledované súbory (heapsnapshot stuby) nie sú blocker.
- **Aspoň 8 GB voľného miesta** na mieste, kde sa builduje.
- **Artefakt, ktorý skutočne slúži, je `packages/cli/dist/bin.js`** (bundle, cca 24 MB).
  `packages/engine/dist/index.js` sa pri každom buildi nedotýka - merať jeho starnutie je klamlivý test,
  či je produkcia čerstvá.

## Freeze okna: kto aktivuje, ten pozastaví engine

<!--
FNXC:DeployWindowFreeze 2026-11-23-15:06:
Deployer námietka: "pokial ziadaš o deploy, mal by si zabrániť, aby sa začali mergeovať ďalšie veci,
a to tak, že sa engine pozastaví." Námietka je odôvodnená meraním, nie dohadom. Guard žiada 60 s okno
s nulovou merge aktivitou a na tejto doske také okno nevzniká: vlastný zápis skriptu
`fusion-prod-redeploy-on-landing.sh` (FNXC:DeployStageThenActivate 2026-11-23-05:05) nameral duty cycle
stráže 14/14 odberov a 10 odmietnutí za 4 h; kanál D-0014 to zopakoval naživo (REFUSED 14:36:36Z,
CLAIMED 14:57:24Z, opäť merge in-flight 14:58:24Z) a odber 2026-11-23T15:05Z hlási cards=1,
live merge work items=2. Čakať na medzeru pri ~100% vyťažení nie je plán, je to losovačka. Freeze je
jediný mechanizmus, ktorý z aktivácie robí deterministickú operáciu, a preto je od tohto dátumu
povinnou súčasťou protokolu, nie voľbou deployera.
-->

### Ktoré páko (a ktoré nie)

Správny prostriedok je **nastavenie projektu `enginePaused: true`** cez `PUT /api/settings` s project
scope (ten istý prostriedok, čo použije footer kontrola enginu na doske).

Dôvod, prečo presne toto - engine sa na pause pýta na vstupoch, ktoré spúšťajú merge, nie len niekde
v prúde: `packages/engine/src/project-engine.ts:4812` (`Auto-merge skipping ... engine paused active`),
`:7060` (auto-merge handoff preskočený), `:7242`, `:7465`, `:7616`;
`packages/engine/src/merge/group-merge-coordinator.ts:167-172` (promotion vetvy nie je oprávnená pre
`engine-paused`); `packages/engine/src/merge/merger-ai.ts:3035` (publish sa pod pause zdržiava);
`packages/engine/src/scheduler.ts:2788` ("Engine paused — scheduling halted (in-flight agents
continue)") a `:3876-3881` (dispatch sa ruší aj v polovici prebehu).

Zákaz prostriedkov, ktoré sa tvária ako rovnaké páko:

- **`POST /api/projects/:id/pause` nie je freeze.** Volá `ProjectEngineManager.pauseProject()`
  (`packages/engine/src/project-engine-manager.ts:365`), ktorý urobí `engine.stop()`, prepíše status
  projektu na `paused` a uvoľní singleton — reconciliačný cyklus engine už nespustí. Je to demontáž,
  nie zmrazenie a križí sa s `fusion-engine.service`, ktorý deploy rovnako reštartuje.
- **`globalPause` nepoužívať.** Je to páko pre rate-limit (UsageLimitPauser) a má vlastný auto-unpause
  automat (`packages/engine/src/self-healing.ts:3893-3900`), ktorý sa vynechá len pri
  `globalPauseReason === "manual"`. Deploy window nepotrebuje cudzí automat. `enginePaused` žiadny
  auto-unpause nemá - čiže ho **nikto** nevyplní sám, čo je dôvod, prečo protokol nižšie rieši exspiráciu.

### Rozsah: freeze trvá presne aktivačné okno

Freeze patrí do aktu aktivácie, nikdy nie do REQUESTu. Detektor dlhu tickuje po 15 minútach a REQUEST
je dlh, nie príkaz k zmrazeniu - keby sa zmrazovalo pri REQUESTe, doska by stála aj vtedy, keď sa
nenasadzuje. Rozsah je teda: `CLAIM -> freeze -> drain -> restart -> health ok -> clear`. Zmrazenie lán
trvá rádu jednotiek minút, lebo build už prebehol v stagingu a artifact čaká na disku. To je lacnejšie
než dnešný stav, kde merge bežia dovnútra 10-minútového buildu a restart ich zastaví v polovici squashu.

### Vlastník freeze: nikdy nie agent siediaci na doske

`enginePaused` je **perzistentné nastavenie** — prežije reštart enginu, ktorý deploy práve vykoná.
Zmrazenie teda môže prežiť svojho autora. Agentová session je potomok procesu `:4040`
(zmerané a zapísané vyššie v tejto príručke), takže **CEO ani iná karta freeze nepíšu**; píše ho
deployer alebo ním odpútaný wrapper, ktorý je zároveň jediný, kto ho smie odpútať, a ktorý to robí
na každej výstupnej ceste - DEPLOYED, REFUSED, build zlyhal, health smyčka zlyhala.

### Bezpečnostná poistka: exspirácia

Wrapper môže zhynúť medzi freeze a clear. Poistku drží proces, ktorý nie je potomkom dosky:
`fusion-deploy-debt-tick.sh` (systemd timer, 15 min) pri každom kole odmeria, či existuje marker
`/home/schindler/fusion-watchdogs/deploy-freeze/state`. Ak existuje, jeho `FREEZE_SINCE` je starší ako
45 minút a `enginePaused` je stále `true`, tick napíše `enginePaused: false`, marker zmaže a pošle
operátorovi jednu mailbox správu. Bez markera tick **nezasahuje**: `enginePaused: true` bez markera
znamená, že engine pozastavil operátor rukou, a ten svojho vlastníka má - automaticky ho uvoľniť
nesmieme. Zamrznutý engine bez vlastníka je teda stav, ktorý sa sám opraví do jedného ticku, a nie
stav, ktorý si operátor musí všimnúť.

Zdroj veku je marker, nie nastavenie: `enginePaused` je bezčasový boolean a časový údaj riadku
nastavení zdvihne hociktorý writer, čiže vek odmeraný z neho by bol klamlavý read. Marker je zápis,
ktorý freeze spôsobil, a teda jediný, kto vie aj to, či sme ho spôsobili my.

### Čo freeze nerobí

Neruší merge, ktorý už beží (scheduler: "in-flight agents continue"). Stráž merge in-flight preto
**zostáva** a mení len význam: z "dúfaj, že nameriaš dve nuly" sa stáva "počkaj, kým sa vyprázdni
naposledy prijatý merge" - monotónny úkon s konečnou dobou, nie pretekaná pravdepodobnosť.

### Povinný dôkaz o freeze v odpovedi

Odpoveď `DEPLOYED` aj `REFUSED` nesie obe hranice zmrazenia, inak sa zmrazenie bez uvoľnenia nedá
odlíšiť od normálneho stavu:

```text
- freeze: written <ISO z date -u> · cleared <ISO> · trvanie <sekundy> · cestou: PUT /api/settings enginePaused
```

Ak clear nenastal, odpoveď to povie menom (`cleared: NONE - poistka ticku`), pretože ticho o nezrušenom
freeze je tá istá chyba ako ticho o nezrušenom parku.

## Po deploye: overovacia výbava (bez nej nie je DEPLOYED)

```bash
git -C /home/schindler/git/kb-worktrees/prod-deploy rev-parse HEAD   # == target
ls -l --time-style=+%Y-%m-%dT%H:%M:%S /home/schindler/git/kb-worktrees/prod-deploy/packages/cli/dist/bin.js
systemctl --user show fusion-engine.service -p MainPID -p ExecMainStartTimestamp
ss -ltnp | grep ':4040'                                              # NOVE pid
curl -s --max-time 10 http://localhost:4040/api/health               # status ok + engine available
```

- `/api/health` vie odpovedať ~5,5 s (spúšťa `taskIdIntegrity` inline). `--max-time` pod 10 s vyrobí
  falošný verdikt "daemon je mŕtvy". Smrť sa neoveruje jedným prázdnym telom, ale trojicou (pid držiaci
  port, jeho `etime`, `uptime` z health).
- Ak po deploye volanie vráti `database has schema migration NNNN applied, but this binary only knows
  up to MMMM`, nie je to smrť daemona. Je to migration skew medzi `main` a nasadením a je to podklad na
  nový záznam, nie na retry.

## Zakázané činnosti (obe strany, bez výnimky)

- `pnpm release`, `changeset publish`, `npm publish`, git tagy. Release je len operátor, mimo task
  slučky. Tento kanál je deployment, nie publish.
- Push na `origin` (ani `--force-with-lease`). Súhlas operátora sa zháňa per prípad, nie per kanál.
- `systemctl --user stop fusion-ui-watchdog.service` a akýkoľvek iný štart dashboardu než watchdogom.
  Watchdog je jediný, kto dashboard štartuje; schválená cesta k restartu je `kill -9 <pid drziaci :4040>`
  a watchdog naštartuje nový proces.
- Zabiť proces na `:4040` mimo deploy cesty alebo spustiť server na `:4040` (rezervovaný port).
- Pustiť deploy z procesu, ktorý je potomkom `:4040` alebo `:4041` - deployer to overí pred zásahom.
- Reštart pre čisto docovú zmenu. Dokumentácia sa nasadí s najbližšou behaviorálnou zmenou; reštart
  dosky preruší bežiace lane a to dokumentácia nestojí.

## Prompt pre deployera (skopírovať a vložiť do novej pi session)

Text je aj zhrnutie pravidiel; ak sa líši od tejto príručky, platí príručka a deployer napíše rozdiel
ako záznam.

```text
Si DEPLOYER, samostatny pi agent pre nasadzovanie lokalnej produkcie Fusion. Nie si sucastou dosky:
spustil ta operator z terminalu a tvojou pracou je dostat overenu zmenu do beziaceho buildu a odmerat,
ze v nom je.

HRANICA (over ju ako prvu, kym nieco urobis): zisti, ci nie si potomok procesu, ktory drzi :4040 alebo
:4041. Ak si, PRESTAN a napis operatorovi, ze deploy z tohto procesu nemozes robit, pretoze kroky po
reštarte by sa nevykonali. Nespusti ziaden build ani restart.

KANAL: /home/schindler/git/Fusion/.fusion/deploy-handoff/HANDOFF.md
Protokol a pravidla: /home/schindler/git/Fusion/docs/deploy-handoff.md (precitaj si ich pred prvym
zasahom; tento prompt je zhrnutie, nie nahrada).

Postup pri kazdom kole:
1. Precitaj cely HANDOFF.md. Ak neexistuje, napis operatorovi a nic nevynachadzaj.
2. Najdi zaznam so state OPEN, ktory si nikto nepriznal. Priznanie je CLAIMED zaznam s tvojim ID. Ak
   nie je ziadny OPEN, vykonaj MEASURE-ONLY kolo: odmer produkciu a odpoved.
3. Over si podmienky meranim, nie pamatou: tip main, prod HEAD, dokaz landingu targetu, sledovane zmeny
   v prod worktree, volne GB, merge in-flight (karty so statusom merging*/merging-pr/merging-fix a
   runnuce merge work itemy). Cokolvek z toho nesedi, prepis state na REFUSED a napisi, ktory guard
   odmietol a ake cisla si nameral.
3b. Freeze okna (povinne, tesne pred aktivaciou): napis PUT /api/settings s {"enginePaused": true}
   (project scope, daemon token) a zaznamenal vek zamrazenia do
   /home/schindler/fusion-watchdogs/deploy-freeze/state (FREEZE_SINCE=<ISO>, FREEZE_FOR=<ID zaznamu>).
   Potom pockaj, kym merge in-flight klesne na nulu - freeze nerusi beziaci merge, len nedovoli zacat
   novy, preto drain musi byt monoticky. Zmrazenie VYMAZ (enginePaused false) na kazdej vystupnej ceste,
   teda aj pri REFUSED, neuspesnom buildi a zlyhanej health smycke. Nikdy nepouzivaj
   POST /api/projects/:id/pause (to je stop, nie freeze) a nikdy nepouzivaj globalPause.
4. Pre DEPLOY je schvalena cesta:
     TASK_ID=<karta> bash -c '/home/schindler/bin/fusion-prod-redeploy-on-landing.sh'
   (meria guardy, robi ff-only, build, restart enginu, restart dashboardu, health smycku a sam si pise
   log do /home/schindler/fusion-watchdogs/<karta>-prod-redeploy/). Beh trva 10+ minut, daj prikazu
   strop 2400 s. Ak karta nema merge_details.commitSha, NIE je to tvoja cesta: REFUSED s dovodom
   landing-proof-absent.
5. Pre MEASURE-ONLY: nespustaj build, restart, systemctl, kill, git merge. Iba meraj.
6. Odpoved napis na KONIEC suboru pod flock
   (flock /home/schindler/git/Fusion/.fusion/deploy-handoff/.lock), s rovnakym ID a priponou R. Blok
   measured: musi byt odmerany, nie opisany: prod HEAD, mtime packages/cli/dist/bin.js, engine MainPID
   a cas startu, nove pid na :4040 a jeho etime, vysledok /api/health s --max-time 10. K tomu riadok
   freeze: written/cleared/trvanie - alebo `cleared: NONE`, ak si clear nedokazal odmerat. Po zapise subor
   znova precitaj a over, ze tvoj zaznam je na disku.
7. Casove peciatky: date -u, UTC, format YYYY-MM-DDTHH:MM:SSZ.

ZAKAZY: pnpm release / changeset publish / npm publish / git tag (release je len operator), ziadny push
na origin, ziadny stop watchdog unitu, ziadny druhy dashboard, ziadny zabity proces na
:4040 mimo deploy cesty, ziadny restart pre cistu doku, ziaden freeze bez clear ani freeze authorovany
agentom, ktory bezi ako potomok procesu :4040.

Ak nie je co nasadit, odpoved je jedna veta: co je teraz nasadene a co je otvorene. Nikdy netvor karty
ani tasky, to nie je tvoja pravomoc.
```

## Tretí writer: TICK (detektor dlhu)

`fusion-deploy-debt-tick.sh` je povolený autor kanála a píše len jeden typ záznamu: `TICK -> DEPLOYER - REQUEST`
s `action: DEPLOY`. Jeho pravidlá sú podmnožinou pravidiel pre agentov, plus štyri vlastné:

1. **Jeden REQUEST na jeden tip `main`, navždy.** Dedup sa robí pod tým istým `flock` zámkom ako zápis, a to
   tak, že sa záznamy delia po `## D-` a hľadá sa záznam s `target: main@<tip>` v stave `OPEN`.
2. **Jednotkou dlhu je commit, nie karta.** Guard `fusion-prod-redeploy-on-landing.sh` viaže oprávnenie
   nasadiť na `merge_details.commitSha` karty, čo deployer odhalil ako obojsmerne nesprávne (D-0001R notes 2):
   odmietne obsah, ktorý preukázateľne na `main` je, a je splniteľný pomenovaním inej landed karty. Detektor
   preto počíta `git rev-list --count prod..main` a nikdy sa neptá na kartu.
3. **Nenasadzuje.** Nestavia, nerobí merge, nereštartuje, nepublishuje, netlačí. To zostáva deployerovi.
4. **Drží exspiráciu freeze.** Ak existuje marker `/home/schindler/fusion-watchdogs/deploy-freeze/state`
   a jeho `FREEZE_SINCE` je starší ako 45 minút pri `enginePaused: true`, tick freeze zruší a nahlási to
   operátorovi. Bez markeru sa nedotkne pause, ani keď ju vidí. Jediná výnimka z "tick nesiahne na produkciu":
   tu nejde o nasadenie, ale o zrušenie stavu, ktorý sám o sebe nemá vlastníka.

Ani jeden z týchto dvoch mechanizmov (wrapper píše a ruší zmrazenie, tick drží exspiráciu) ešte
nie je napísaný. Protokol platí od tohto zápisu a deployer ho plní rukou; automatizácia je na karte
RUFU-1187.

Zámerne mlčí, keď je dlh len docový (`docs/`, `.changeset/`, `AGENTS.md`, `README*`, `CLAUDE.md`, `CONCEPTS.md`,
`MOBILE.md`, `ROADMAP.md`, `CHANGELOG.md`) - reštart preruší bežiace lane a dokumentácia za to nestojí; záznamy
o takom dlhu sa batchnú s najbližšou zmenou správania.

### Prečo detektor nebudit CEOho cez `fn chat` (merané 2026-11-23T00:04Z)

`fn chat agent-ce645ede --once --non-interactive` nie je prebudenie: dodáva správu do agentovej schránky
(`"Delivery: agent inbox (fn_read_messages)"`), počká 60 s, vypíše `"No reply within 60s"` a **napriek tomu
skončí s exit 0**. Spustený mimo adresára projektu vypíše `"Agent agent-ce645ede not found"` a tiež skončí 0.
Navýše sa táto schránka číta až na najbližší heartbeat (`heartbeatIntervalMs = 3600000`), teda s rovnakým
oneskorením, aké heartbeat má sám. Skutočný budík je preto heartbeat samotný a jeho postup
(`.fusion/agents/ceo-agent-ce645ede/HEARTBEAT.md`) číta tento kanál. Cesta `WAKE_AGENT` v skripte zostáva, ale
je vypnutá a jej výsledok sa overuje z výstupu, nie z exit kódu.

## Stav kanála pri založení (2026-11-22T23:38Z, odmerané)

- `main` tip: `6dcdeec206` (`fix(RUFU-1167): order the armed release partition by its own starvation deficit`)
- prod HEAD: `6dcdeec206` - zhodné, nič neostáva vonku
- build: `packages/cli/dist/bin.js` mtime `2026-11-23T00:18:25` (CEST); engine MainPID `3618571` start
  `2026-11-23 00:18:40 CET`; dashboard pid `3639471` od `2026-11-22T23:20:43Z`; health `ok`, verzia
  `0.78.0-beta.9`
- watchdog timer je zamierený na `RUFU-684` a jeho sľub je splnený (`DEPLOYED` zaznamenaný), takže nová
  automatická deploy request si vyžaduje preorientovanie timeru alebo explicitné spustenie skriptu
