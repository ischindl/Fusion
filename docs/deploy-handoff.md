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
| Aktivacný požiadavok stráže (`ACTIVATE`) | cestu pomenie `node scripts/prod-redeploy-marker.mjs --resolve`; nikdy nie cesta, ktorú si writer odvodí zo svojho `TASK_ID` (sekcia „Aktivačný požiadavok: kam sa píše“) |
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
- target: main@239e9a431bfd690455d983e3c0bbb320a14a6095 - <predmet commitu>
- proof: <ako je dokazany landing: merge_details.commitSha | git merge-base --is-ancestor>
- why: <jedna veta: ake riziko zostava vonku, kym to nie je nasadene>
- verify: <obsahova kontinencia targetu v produkcii: merge-base --is-ancestor <target40> HEAD + lag, nie rovnost HEAD>
- body: <volitelne, najviac 5 riadkov>
```

<!--
FNXC:DeployHandoffVerify 2026-12-20-14:50 (RUFU-1306):
Zaznam D-0114 mal verify: nastaveny na `nasadena hlava = 6dc5b6637287` - vyrobene 12-znakove SHA,
ktore neexistuje ako git objekt (provenancia merana v D-0114M). Jeho zaverecny recheck porovnaval
`prod HEAD po == target` rovnostou retazcov, takze sa request uviazol v RETRY slucke (19 zaznamov,
D-0114L), hoci bol obsah nasadeny od druheho pokusu. Verifikacia dorucenia je preto obsahova
kontinencia (merge-base --is-ancestor + lag), nie rovnost dvoch HEAD.
-->

`verify:` menuje **meranie**, nie predpoklad: overenie dorucenia je obsahova kontinencia -
`git -C <prod> merge-base --is-ancestor <target40> HEAD` plus pocet commitov, ktore produkcia
navyse alebo ktore jej chybaju (`lag`). Rovnost dvoch HEAD (`nasadena hlava = <sha>`) nie je
overenim dodania: hlavna vetva sa medzi requestom a nasadenim pohne a rovnost sa stane skoro vzdy
falosnou. Kontra-priklad z historie kanal: request `D-0114` mal `verify:` nastavené na
`nasadena hlava = 6dc5b6637287` - vyrobene 12-znakové SHA, ktore neexistuje ako git objekt
(opravu zaznamenal `D-0114M`); jeho zaverecny recheck porovnaval `prod HEAD po == target` a
request uviazol v RETRY slucke so 19 zaznamami (`D-0114L`).

`target` je vždy nemenný plný 40-znakový SHA v malých hex znakov (tvar `main@<sha> - <predmet>` je
prípustný); 12-znakový skratkový tvar je meno commitu, nie target, a checker ho odmietne pravidlom
`target-sha-not-40` (podrobnosti v sekcii „Target a kontinencia“ nižšie).

Odpoveď má rovnaké ID s príponou `R` a dve povinné polia, ktoré doteraz nevyrábal nijaký writer:
riadok `freeze:` s oboma hranicami zmrazenia a blok `measured:` so šiestimi číslami. Bez nich nie je
odpoveďou ani `DEPLOYED`, lebo zamrznutý engine bez vlastníka vyzerá z produkcie rovnako ako engine,
ktorý práve nič nedelá – a presne touto zámenou sa stratili záznamy `D-0014K2` a `D-0019V`.

```text
## D-0007R - 2026-12-20T16:20:00Z - DEPLOYER -> CEO - DEPLOYED
- state: CLOSED
- action: DEPLOY
- target: main@239e9a431bfd690455d983e3c0bbb320a14a6095 - <predmet commitu>
- freeze: written=2026-12-20T15:58:03Z cleared=2026-12-20T16:18:41Z duration=1238 age=- stale=no via=enginePaused-settings
- measured:
  - prod HEAD: 239e9a431bfd690455d983e3c0bbb320a14a6095 (obsahuje target: 239e9a431bfd690455d983e3c0bbb320a14a6095 ANO, lag 0)
  - build: packages/cli/dist/bin.js 9123456 bajtov, mtime 2026-12-20T15:57:10Z
  - engine: MainPID 536126 start 2026-12-20T11:41:02Z
  - board: :4040 pid 412993, etime 04:38:12, /api/health status ok, engine available true
  - oproti procesu: STALE o 15118 s (build mtima 2026-12-20T15:57:10Z je novsi ako start procesu 2026-12-20T11:41:02Z)
  - cas merania: 2026-12-20T16:19:55Z
- script: <kde a ako sa deploy pustil, exit code>
- notes: <co sa líšilo od očakávania>
```

<!--
FNXC:DeployHandoffEcho 2026-12-20-14:52 (RUFU-1306):
Odpoveď cituje target requestu doslovne - nikdy ho neprepočítava ani neskrivuje. D-0114M ukázal,
že inak vzniká druhá kópia targetu, ktorá sa od requestu líši (vyrobené SHA).
-->

Odpoveď **cituje target requestu doslovne** - presne ten 40-znakový SHA, ktorý request napísal,
nikdy ho neprepočítava, neskrivuje ani neodvodzuje z hodnoty `prod HEAD`. Ak sa target requestu
nedá prečítať ako presne 40 malých hex znakov, blok odpoveď odmietne (`target-unresolvable`)
namiesto toho, aby si target opravil sám.

Tieto dve polia nevyrába dobrá vôľa writerov, vyrába ich vsuvný blok
`docs/deploy/fusion-handoff-reply-fields-block.sh` a kontroluje ich
`node scripts/check-deploy-handoff-replies.mjs` (bez argumentov meria celý produkčný kanál,
jedným alebo viacerými argumentmi sa dajú merať konkrétne súbory či adresár, `--since <ISO>` zúži
obdobie, `--board-port <port>` merí dosku
na inom portu a `--json` dáva strojom čitateľné výstupy; ukončenie je 0 bez chýb, 1 pri chybe a 2 pri
prázdnom výbere, takže „neskontrolloval som nič“ nikdy nevyzerá ako zelená). Okrem `--board-port` platí
navždy tvrdé `:4040` – parameter existuje len preto, aby ho testovacie púzdro mohlo nahradiť vlastným
portom bez toho, aby siahalo na produkčnú dosku.

Epocha pravidla je `2026-11-29T16:04:14Z` – hodnota
`ANSWER_FORMAT_EPOCH` v `scripts/lib/deploy-handoff-record.mjs`, teda jediný zdroj, ktorý ju drží.
Záznam napisaný pred ňou je história: checker ho spočíta ako `legacy` a nikdy z neho nespraví chybu,
lebo append-only kanál sa nedá opravovať spätne a trvale červená kontrola je slepá kontrola.

Trvale červená ale nesmie byť ani to, že checker niečo nevie prečítať. Záznam, ktorého hlavička
obsahuje nejmenovaný smer (`headerUnparseable`) alebo ktorý nemá plný inštant (`undated`), sa preto
nemôže tváriť ako história len preto, že je nečitateľný: jeho vek sa skúsi doložiť najprv vlastným
telesh (akýkoľvek plný inštant vnútri záznamu) a potom pravidlom „len pridávať na koniec“ – ak je v
tom istom súbore za ním záznam datovaný pred epochou, skorší záznam musí byť starší tiež. Takých
záznamov je počet `legacyByOrder`. Záznam, ktorého vek nie je doložiteľný nijako, sa hlási ako chyba,
lebo presne na konci append-only logu sedí to nové, čo má kontrola chytiť. A veta
`OK, but nothing was judged` znamená presne to, čo hovorí: po epoche zatiaľ nevznikla nijaká odpoveď,
takže zelená nič nevypovedá o writeroch – prvá odpoveď napísaná týmto blokom z nej urobí úsudok.

Obe skutočnosti viaže test `scripts/__tests__/deploy-handoff-replies.test.mjs`: každé kľúčové slovo
gramatiky niže musí byť v tejto príručke doslova a každá konkrétna ukážka, ktorú príručka tlačí,
musí projť vlastným parserom – inak test zlyhá.

### Gramatika odpovede: `freeze:` a `measured:` (RUFU-1204)

`freeze:` riadok je šestica kľúčov v tomto poradí a žiadny ďalší kľúč nie je povolený:

```text
- freeze: written=<ISO|ABSENT:code> cleared=<ISO|NONE|already-unfrozen|ABSENT:code> duration=<sekundy|-> age=<sekundy|-|NA> stale=<yes|no> via=<enginePaused-settings|expiry-tick|ABSENT:code>
```

Pravidlá, ktoré za tým stoja a ktoré checker skutočne kontroluje:

- **Hranica, ktorú writer nemohol pozorovať, sa menuje, nedopĺňa sa odhadom.** `written` a `cleared`
  prijímajú len ISO inštant alebo `ABSENT:<code>`. Kódy sú uzavretá množina:
  `marker-missing`, `marker-unreadable`, `marker-field-missing`, `cleared-before-reply`,
  `not-this-writer` menuujú marker; `record-not-found`, `claim-epoch-missing`, `claim-expired` menujú
  odmietnutie samotného writera (Request v kanale nie je, nemá claim epochu, alebo je claim starší
  ako `DHT_RECORD_TTL_S`). Nový kód musí vzniknúť tu a v `FREEZE_ABSENCE_CODES`, nie pri písaní
  odpovede.
- **`cleared=NONE` a `cleared=ABSENT:cleared-before-reply` sú dva rôzne pozorovania.** Prvé hovorí
  „pri pohľade na marker bol engine stále zamrznutý“, druhé „marker už neexistoval a nijaké dôkazy
  nemenujú túto odpoveď“ – teda nejde o zamrznutý engine, ale o zavreté okno, ktoré odpisujeme oneskorene.
  `already-unfrozen` je tretie: uvoľnenie už nastalo skôr, než sme ho stihli zavolať.
- **Otvorené okno má `duration=-` a nesie `age`.** Uzavreté s dvoma inštantmi má `duration`
  = rozdiel hraníc (checker overí, že sedí) a `age=-`. `age=NA` je čestné „vek som neodmeral“ a
  nesmie sa snúbiť s `stale=no`, lebo `stale=no` je práve to tvrdenie, ktoré bez veku nemožno urobiť.
- **`stale` je hlasovanie o poistke, nie o pocitoch.** Pri otvorenom okne musí sedieť voči
  `FREEZE_TTL_S` (2700 s, poistka RUFU-1187): vek nad_bound musí niesť `stale=yes`.
- **`via` hovorí mechanizmus, nie cestu.** `enginePaused-settings` pre páko, ktoré zmrazilo
  nastavenie, `expiry-tick` pre poistku, ktorá okno ukončila sama.

Poradie zdrojov hraníc je dané a writer ho nesmie zamieňať: **S1** vlastné inštanty tohto writeru
(zapísané v tom istom procese, čo freeze robil), **S2** dôkazový riadok vlastníka freeze
(`freeze: written ... | cleared ...` wrappera alebo `freeze-expiry:` riadok ticku – jediný zdroj,
ktorý prežije uvoľnenie a vie dosadiť obe hranice), **S3** živý marker (ten dokáže len „stále
otvorené“, preto nikdy nemôže vyniesť cleared inštant), **S4** pomenovaná absencia. Nie je to
rebríček spoľahlivosti, ale rozdiel v type dôkazu: S3 pozeral do súboru, S2 čítal cudzie meranie.

Ak S1 až S3 nepriniesli nijakú hranicu, odpoveď nesie povinný sprievodný riadok, ktorý menuje
každý zdroj a čo odmietol – aby sa „nevidel som to“ nedalo zamieňať s „stalo sa to“:

```text
- freeze-absence-evidence: S1=<cesta>:<dovod> S2=<zdroj>:<dovod> S3=<cesta>:<dovod>
```

Dôvody, ktoré sa v tom riadku objavujú, majú tiež uzatvorenú množinu, aby z nich čitateľ rozlíšil
neurčitý a konkrétny neúspech: `answered` (zdroj odpovedal, hranicu si zobral iný zdroj),
`unreadable-or-missing`, `field-FREEZE_SINCE-missing`, `field-FREEZE_WRITER-missing`,
`foreign-writer=<meno>` a `foreign-target` – posledné dva menujú marker, ktorý síce existuje, ale
nexkládá sa na túto odpoveď, a preto majú kód `not-this-writer`, nie `marker-missing`.

`measured:` blok má šesť čísel a každé buď nameranú hodnotu, alebo `ABSENT:<dovod>`:
`prod HEAD:` (plných 40 hex znakov, nie 12-znakový skratkový tvar zaimprovizovaný v `D-0014K2R`),
`build:` (cesta k artefaktu plus jeho `mtime`), `engine:` (`MainPID` a štart procesu),
`board:` (listener na `:4040`, jeho pid a health sejma – health môže stáť v tom istom riadku alebo
v samostatnom `health:` riadku, oboje je platné), `oproti procesu:` (verdikt `čerstvy` alebo
`STALE o <sekundy> s`, teda či nasadený build predchádza štartu procesu alebo nie) a
`cas merania:` (kedy presne sa meralo). Číslo, ktoré sa nenašlo, má meno a dôvod; prázdne pole ani
„neviem“ nie sú hodnota.

**Ako sa to číslo smie zmerať (RUFU-1300).** Dve z týchto šiestich čísiel (`engine:` a `oproti procesu:`) sa
nedajú vypísať od ruky, musia pochádzať z jedného dotazu na manažera, ktorý unit vlastní. Writer ich preto
kladie takto a odpovedajúci to má overiť rovnako: manager unitu sa **menuje** premennou
`DHT_SYSTEMCTL_SCOPE` (`user` na tohtom hostiteľovi, `system` hostiteľ s unitom systémovým); nevolá sa
`systemctl show` bez scope, lebo systémový manažér odpovie o cudzom unite `MainPID=0` s prázdnym časom a
návratovou kodou 0 – teda nič na výstupe nehovorí, že sme sa opýtali zle. Property sa čítajú **podľa mena** z
`Key=Value` výstupu (`-p MainPID -p ExecMainStartTimestamp` bez `--value`), nikdy podľa pozície riadku:
systemd 262 odpovedá na `-p MainPID,ActiveEnterTimestamp` tak, že čas ide **pred** `MainPID`, a pozíčné
čítanie by z dátumu urobilo pid a zo skutočného pidu čas – a checker také pole prijme, lebo `engine:` požaduje
len číslicu. Štart procesu sa pýta na `ExecMainStartTimestamp`, nie na `ActiveEnterTimestamp`: svedectvo sa
vzťahuje na proces, nie na unit, a unit, ktorý sa len pre-aktivoval bez nového main procesu, by inak dostal
započítaný restart, ktorý nebol. Prázdna hodnota času sa **zamietne pred** parsovaním, pretože GNU `date` prázdny
reťazec neodmietne – `date -u -d "" +%s` odpovie `1796083200`, čo je `2026-12-01T00:00:00Z`, teda dôveryhodne
vyzerajúci štart, ktorý ticho obráti verdikt o čerstvosti na akomkoľvek hostiteľovi, ktorého engine neštartoval
o polnoci. Nemenovaný scope je odmietnutie `ABSENT:scope-unknown:<hodnota>` a bez dotazu, nie default. Tieto
tyri pravidlá drží `docs/deploy/tests/run-reply-fields-tests.sh` (shimovaný `systemctl`, žiadna sieť, žiadny
`:4040`), ktorý púšťa aj `bash docs/deploy/tests/run-tests.sh`.

## Aktivačný požiadavok: kam sa píše (RUFU-1380)

<!--
FNXC:DeployActivationPath 2026-12-06-19:07:
Záznam D-0162a napísal ACTIVATE marker pre main@2dce62c5f9 do
`/home/schindler/fusion-watchdogs/rufu-1008-prod-redeploy/ACTIVATE` a súbor sedel na tip presne - a
napriek tomu sa nikam nedostal, lebo jediná nainštalovaná stráž beží s
`Environment=TASK_ID=RUFU-684 TARGET=main` a číta `rufu-684-prod-redeploy/ACTIVATE` (merané
2026-12-06T10:2xZ a overené 2026-12-06T19:0xZ: živý adresár ACTIVATE vôbec neobsahoval, mŕtvy áno,
41 bajtov). Writer si cestu vypočítal zo svojho `TASK_ID`, stráž ju počíta z `TASK_ID` vo vlastnej
unitke a tieto dve čísla sa zhodnú náhodou. Z kanála sú pritom oba stavy nerozlíšiteľné: request
existuje, súbor existuje, tip sedí. Toto je tá istá porucha ako RUFU-425 (meranie na zlom mieste) a
RUFU-1300 (prázdna odpoveď zo zlého manažéra), len o úroveň vyššie - adresár je súrodenec z tej istej
rodiny unitiek, takže aj `ls` klame. Pravidlo: cestu k ACTIVATE nikto neuhádne, povie ju nástroj,
ktorý sa opýtal manažéra.
-->

Jediný povolený writer markera je `scripts/prod-redeploy-marker.mjs`. Adresár neurčuje odhadom -
pýta sa ho unitky, ktorú init systém naozaj spustí:

```bash
node scripts/prod-redeploy-marker.mjs --resolve                 # len ukáže, kde stráž číta (nič nepíše)
node scripts/prod-redeploy-marker.mjs --write --tip <40-hex>    # zapiše požiadavok, ale len tam, kde --resolve ukázalo
```

Rozhodnutie padá v tomto poradí a výstup vždy povie, ktorý zdroj odpovedal
(`resolved_from=environment|unit-file`):

1. **Manager sa menuje, nikdy sa nehadá.** Scope vezme z `--scope`, potom z `DHT_SYSTEMCTL_SCOPE` a
   nakoniec z predvoleného `user`. Hodnota mimo `user|system` je odmietnutie `scope-unknown` **bez
   jediného** dotazu - systémový manažér odpovie na cudziu user unitku prázdnym `Environment=` a
   návratovou kodou 0, čo je presne tá prázdna-odpoveď-ako-pravda, čo už chytila RUFU-1300.
2. **Jeden dotaz, vlastnosti čítané podľa mena.** `systemctl <scope> show <unit> -p LoadState
   -p UnitFileState -p ActiveState -p FragmentPath -p Environment`, parsované z `Key=Value` podľa kľúča.
   Podladiť sa na pozíciu riadku by bol ten istý omyl, čo obráti `engine:` číslo v odpovedi.
3. **Prázdne `Environment=` nie je absencia požiadavku, je to signál, že sme sa opýtali zle.** Vtedy
   nástroj číta nainštalovaný fragment (`FragmentPath`) a jeho `Environment=` / `EnvironmentFile=`.
   Ani jeden zdroj neodpovedal: `env-unresolvable`. Default sa nedosadí nikdy.
4. **Poradie vnútri prostredia kopíruje wrapper:** `ACTIVATE_MARKER`, potom `STATE_DIR` +
   `/ACTIVATE`, potom `TASK_ID` cez dolné písmená do `<state-root>/<task-id>-prod-redeploy/ACTIVATE`.
   `TASK_ID=RUFU-684` teda vedie k `rufu-684-prod-redeploy` - veľkosť písmen v unitke nie je časťou cesty.

**Pravidlo zápisu.** Najprv je REQUEST v kanáli (záznam, nie rozhovor), až potom zápis markera; ak
nástroj odmietne, REQUEST zostáva a odpoveď nesie odmietnutie menom. Nástroj **nikdy nevytvára
adresár** - adresár, ktorý neexistuje, je `state-dir-missing`, nie nedostatok, ktorý sa doplní. A
nástroj **nikdy netlačí do adresára, ktorý nijaká nainštalovaná unitka nečíta**: obe cesty menuje
odmietnutie a výstup ich vypíše obe.

**Záznam o požiadavku.** Prijatý zápis vypíše jeden riadok, pripravený na vloženie do odpovede
`D-…R`. Odmietnutie ho nevypíše nikdy, takže riadok v kanáli sám o sebe dokazuje, že zápis prebehol:

```text
- activation-request: path=<absolutna cesta> tip=<40-hex> unit=<unit.scope> resolved-from=<environment|unit-file> at=<ISO>
```

Cesta v ňom je tá, ktorú nástroj po zápise **znova prečítal** a porovnal s požadovaným tipom - rovnaké
pravidlo ako pre záznam kanála („záznam, ktorý nebol po zápise prečítaný, nebol napísaný“). Bez tohto
riadku sa záznam nedá čítať po týždňoch: „požiadali sme o aktiváciu“ a „požiadali sme o aktiváciu do
mŕtveho adresára“ vyzerajú v kanáli rovnako.

**Odmietnutia, ktoré nástroj vie vypísať.** Uzavretá množina; `rc=2` je „opýtal si sa zle“ (nedá sa
rozhodnúť), `rc=1` je rozhodnutie odmietnuť, `rc=0` je prijatý zápis:

| Kód | Čo menuje |
| --- | --- |
| `scope-unknown` | scope mimo `user|system`; odmietne sa pred dotazom |
| `systemctl-unavailable` | manažér neodpovedal vôbec (alebo odpovedal bez `LoadState`) |
| `unit-not-found` | unitka tohto mena v tomto manažérovi neexistuje |
| `unit-masked` | unitka je maskovaná; cestu nevlastní a nemazeme ju, len ju nepoužijeme |
| `env-unresolvable` | ani property, ani fragment nedali nijaké priradenie |
| `unit-file-unreadable` | fragment je nepočitateľný alebo chýba, a property bola prázdna |
| `task-id-missing` | prostredie existuje, ale neobsahuje ani `TASK_ID`, ani `STATE_DIR`, ani `ACTIVATE_MARKER` |
| `task-id-unsafe` | `TASK_ID` nie je jedna bezpečná zložka cesty (oddelovač, `..`, absolútna cesta) |
| `state-dir-missing` | živý adresár na disku nie je; nástroj ho nevytvorí |
| `state-root-relative` | `--state-root` je relatívna cesta; adresu stráže nemožno dokoncit z práveho adresára, takže nástroj radšej neodpovie nič |
| `dead-directory` | unitka si cestu určuje sama (`STATE_DIR`/`ACTIVATE_MARKER`) a volajúci chcel inú |
| `override-not-in-unit` | volajúci tvrdí `ACTIVATE_MARKER`, ktorý unitka vo svojom prostredí nemá |
| `bad-tip` | tip nie je hex identifikátor; to je chyba zadania, nie stav produkcie |
| `write-unproven` | zápis sa urobil, ale prečítané bajty nie sú požadovaný tip |

Opatrnosť platí aj pre ruku operátora: `echo <tip> > .../ACTIVATE` nie je chránené žiadnym guardom,
tak aj táto cesta ide najprv cez `--resolve`. Rukou písaný marker do adresára, ktorý `--resolve`
nepomenul, je tá istá porucha, len bez nástroja, ktorý by ju priznal.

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

### Target a kontinencia: čo checker považuje za dôkaz nasadenia (RUFU-1306)

<!--
FNXC:DeployHandoffReply 2026-12-20-13:20:
Od RUFU-1306 sa nasadenie nedokazuje rovnosťou SHA, ale obsahom targetu v integráčnej vetve. checker
drží tri pravidlá s vlastným epochovým prahom TARGET_PREDICATE_EPOCH; účinný prah je neskorší z
--since a tohto inštantu, kým ANSWER_FORMAT_EPOCH naďalej stráži pravidlá odpovedí nezmenený. Záznamy
pred prahom sú história, nie chyba - pravidlo, ktoré neexistovalo, keď bol záznam napísaný, ho nesmie
spätné premeniť na červenú.
-->

Nasadenie sa od RUFU-1306 nedokazuje rovnosťou SHA, ale **obsahom targetu v integráčnej vetve**
(`git merge-base --is-ancestor`). checker (`scripts/lib/deploy-handoff-record.mjs`) drží tri pravidlá,
každé so svojim epochovým prahom `TARGET_PREDICATE_EPOCH` (`2026-12-20T12:58:27Z`): účinný prah je
neskorší z `--since` a tohto inštantu, kým `ANSWER_FORMAT_EPOCH` naďalej stráži pravidlá odpovedí
nezmenený. Záznamy pred prahom sú história, nie chyba.

- **Pravidlo 1 `target-sha-not-40`.** Každý záznam, ktorý nesie `target:` — v oboch smeroch, REQUEST
  je autor targetu rovnako ako odpoveď — musí menovať presne 40 malých hex znakov. Tvar
  `main@<sha> - <predmet>` je prípustný; 12-znakový skratkový tvar je meno, nie SHA.
- **Pravidlo 2 `target-comparison-equality` / `target-comparison-missing`.** `prod HEAD:` figúra
  odpovede `DEPLOY` (akákoľvek label spelling, ktorý measured-figure matcher prijíma) staví obsahový
  verdikt `obsahuje target: <sha40> ANO|NE` (prípadne `, lag N`), nikdy `zhoda s targetom`. Hodnota
  bez verdiktu a bez pomenovanej absencie je `target-comparison-missing`; celá figúra `ABSENT:<code>`
  alebo `obsahuje target: ABSENT:<code>` je čestná absencia a pravidlu vyhovuje. Verdikty sú uzavretá
  dvojica `ANO`/`NE` (`CONTAINMENT_VERDICTS`).
- **Pravidlo 3 `re-request-after-contained`.** Keď záznam tvrdí `ANO` pre target, neskorší záznam,
  ktorý to isté vyriešené 40-znakové target znovu otvára (stav `OPEN`/`CLAIMED`, alebo REQUEST s
  `action: DEPLOY`), je hlásený. Kľúčom je vyriešený 40-znakový target, nie jeho zápis — zle
  tvarovaný target je prípad pravidla 1, nie kľúč pravidla 3.

Writer menuje absencie merania kódmi z `DELIVERY_ABSENCE_CODES`:
`target-unresolvable`, `prod-repo-missing`, `git-unavailable`, `predicate-unavailable`. Sú platné v
každom `ABSENT` slot-e rovnako ako kódy `FREEZE_ABSENCE_CODES`; vymyslený kód je chyba, nie prechod.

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

### Implementácia freeze a poistky (RUFU-1187)

<!--
FNXC:DeployWindowFreeze 2026-11-28-07:21:
Oba mechanizmy, ktoré táto príručka volala od 2026-11-23, sú napísané a odskúšané - proti stubu
daemona, nie proti produkcii. Karta RUFU-1187 beží v worktree, ktorej sandbox nedovolí siahnuť na
hostiteľské súbory: `cat /home/schindler/bin/fusion-deploy-debt-tick.sh` aj `ls /home` vracajú
`Command targets a path outside the worktree boundary` (merané 2026-11-28T07:1xZ; aj nástroj `read`
odmieta tou istou vetou). Deliverable preto nemôže byť prepis oboch skriptov - ten by vznikol od nuly
a prišli by sme o ich vlastné guardy, staging, exit kódy a channel writer, teda o presne tie časti,
ktoré sa meniť nesmú. Dodané sú dva vsuvné bloky s presne zadefinovaným miestom vloženia; ich
správanie je overené 125 tvrdeniami proti stubu, ktorý obsluhuje jedine tie tri sejmy, čo freeze
skutočne používa (`GET /api/settings`, `PUT /api/settings`, `POST /api/messages`), a každý verdikt sa
odvodzuje zo `requests.jsonl` a zo stavu na disku, nikdy z výstupu skriptov.

Prečo tie tri sejmy stačia a prečo test nemôže siahnuť na produkciu: `enginePaused` je projektový kľúč
(DEFAULT_PROJECT_SETTINGS v settings-schema.ts) a v GLOBAL_SETTINGS_KEYS nie je, takže PUT
/api/settings ho prijme a refusal na globálny kľúč nemôže nastat; `POST /api/messages` vyžaduje
toId/toType/type/content (1-2000) a odpovedá 201; obe routy stoja za bearer tokenom, lebo EXEMPT_PATHS
neexemptuje nič z nich. Token sa skúša z dvoch zdrojov v poradí, v akom ho píše `fn serve`
(FUSION_DAEMON_TOKEN, potom `daemonToken` zo `~/.fusion/settings.json`), a do logu sa píše iba názov
zdroja, nikdy hodnota.

Dve pravidlá, ktoré inak vypadnú až pri prvom reálnom kole:

1. **Freeze patrí až za skorý exit stráže.** `fusion-prod-redeploy-watchdog.timer` tickuje po 3
   minútach (odmerané `OnUnitActiveSec=3min` v unit súbore 2026-11-28T07:1xZ) a väčšina kôl skončí
   „prod už je na tipe“, teda skôr, než sa vôbec uvažuje o aktivácii. Freeze napísaný pred týmto skorým
   exitom by zmrazil engine každé tri minúty aj vtedy, keď sa nenasadzuje. Kotva teda znie: hneď za
   skorým exitom, tesne pred dvoma odbermi guardu - a vnútri merania guardu sa nemení ani znak.
2. **Vek sa nedá osviežiť.** `FREEZE_SINCE` sa pri znovuobjavení markera neprepisuje, lebo by to
   zničilo význam veku - tick by nikdy nedosiahol 45 minút a poistka by bola mŕtva. Dôsledok je
   pripustený: aktivácia dlhšia ako 45 minút dostane skôr uvoľnené merge, čo je status quo pred
   zmenou (stráž stále beží), nie zaseknuté zmrazenie. Preto hranica musí zostať nad najhorším
   aktivačným oknom.

Exspiračná vetva je fail-closed a má dve ramená navyše, ktoré protokol slovom „expiroval → zruší“
nezahŕňal: keď `GET /api/settings` zlyhá, vyprší alebo vráti 503 `code: "engine-starting"`, tick
**nič nezapíše** a marker ponechá (skúsi to ďalšie kolo); a keď `FREEZE_SINCE` nie je platný dátum,
taktiež nič nepíše - ale mlčať by znamenalo mať zamrznutý engine, ktorý si nikto nevšimne, tak o tom
raz napíše operátorovi a menom povie, že hodnotu nevie prečítať. Rameno „hodnota už je false“ marker
zmaže bez správy, lebo zmrazenie už neprebieha. Bound je vždy tickov: `FREEZE_TTL_S` v markery je len
záznam toho, čo si myslel autor freeze, tick rozhoduje podľa vlastnej hodnoty.

Vlastníctvo má dvoch ownerov a dva tvary predpokladu, pretože nechtiac uvoľniť cudzie okno je ten
nebezpečnejší smer. Wrapper odpustí len to, čo sám spísal: `freeze_owned` je príznak v pamäti, nastavený
až po vlastnom potvrdenom zápise, vlastnom nezávislom read-backu a vlastnom zapísaní markera, a pred
zmazaním si overí, že `FREEZE_WRITER`/`FREEZE_PID` v súbore stále menia tento proces - existencia
markera sama spúšťač nie je. Tick naopak plní úlohu cudzieho upratovníka, preto má jeho predpoklad
opačný tvar: prečitateľný a zastaraný marker **a** živá hodnota `true` spolu; nastavenie samo
neautorizuje zápis žiadnym smerom a `FREEZE_PID` je pre tick len diagnostika, nikdy brána uvoľnenia.

Opakované oznámenie viaže bočný súbor `notify-stamp` v adresári markera, nie marker sám - marker sa
úspešným uvoľnením maže, a keby stamp niesol jeho obsah, ďalšie kolo by nevedelo, že operátor už bol
upozornený. Kľúč stampu je `(FREEZE_SINCE, výsledok)`, čiže nové zmrazenie je nová epizóda a nové
oznámenie; stamp nevznikne, ak sa nič neodoslalo.
-->

**Kontrakt markera.** `/home/schindler/fusion-watchdogs/deploy-freeze/state`, jeden kľúč na riadok,
písaný atomicky (`<path>.tmp.$$` a potom `mv -f`), parsovaný `sed` a nikdy nie `source` - source by
súbor spustil. Kľúče `FREEZE_SINCE`, `FREEZE_FOR`, `FREEZE_WRITER`, `FREEZE_PID`, `FREEZE_TTL_S`; tento
formát je spoločný s RUFU-1204, čiže obe strany ho rozoberajú po kľúčoch a nikdy ho nespúšťajú.

**Kde obe hranice žijú po uvoľnení.** Marker sa úspešným clear zámerne maže, a preto `FREEZE_SINCE` aj
`FREEZE_FOR` sú čitateľné iba kým freeze trvá. Po uvoľnení existujú obe hranice aj namerané trvanie už
iba v riadku watchdog-logu, ktorý wrapper napísal pri uvoľnení - a ak wrapper neodošiel ani po
exspirácii, jediným záznamom je riadok ticku `freeze-expiry:`. RUFU-1204 píše `freeze:` riadok odpovede
práve z tohto zdroja: po cleared teda z logu, nie z markera, ktorý už neexistuje.

**Ako operátor spozná, že uvoľnenie prebehlo.** Tri tvary toho istého riadku sa líšia presne tým, čo sa
stalo: `cleared <ISO>` znamená, že wrapper si uvoľnenie overil nezávislým GET; `cleared NONE - poistka
ticku` znamená, že uvoľnenie sa nepodarilo overiť a marker ostáva ďalšiemu kolu ticku; a
`already-unfrozen` znamená, že pri uvoľňovaní už bola živá hodnota `false` - niekto odpustil pred nami,
čo je úspech a nie zlyhanie. Tickove ramená sa volajú `expired-already-unfrozen`,
`freeze-expiry: expired freeze ... -> released` a `freeze-expiry: ... enginePaused is unreadable`.

**Premenné, ktoré robia stub-test možný** - výchozy sú totožné s produkčnými, takže reálne kolo píše ten
istý súbor, čo písal doteraz: `API` (adresa daemona), `DEPLOY_FREEZE_STATE` (marker), `FREEZE_TTL_S`
(hranica poistky, 2700 s = 45 min), `DEPLOY_FREEZE_LOG` a `DEPLOY_FREEZE_TICK_LOG` (dôkazové riadky),
`DEPLOY_FREEZE_NOTIFY_STAMP` (kľúč „práve jedna správa“), `DEPLOY_FREEZE_SETTINGS_FILE` a
`DEPLOY_FREEZE_TOKEN_SOURCES` (kde sa hľadajú bearer kandidáti), `DEPLOY_FREEZE_PROJECT_QUERY` (ak
daemon nie je naviazaný na jeden projekt, `?projectId=` sa posiela v query, nikdy nie v tele - telo sa
ukladá ako projektové nastavenie), `DEPLOY_MAIN_REPO`, `DEPLOY_FREEZE_FOR` a `DFZ_TICK_EXPIRY_ONLY`.
Testovacie kolo musí mať každú z nich namierenú na scratch: agentská session nesmie napísať nastavenie
skutočného daemona na `:4040` (je jeho potomkom - reštart by ju zabil a `enginePaused` by reštart
prežil) a tick nesmie napísať do skutočného channelu.

**Prečo je channel izolovaný zástavou a nie presmerovaním cesty.** Zámer bol spraviť channel, jeho zámku
a rotačný cieľ premenlivými. Ich literal ale žije v tej časti ticku, do ktorej táto session nevidí, a
vymyslieť override pre neprečítaný kód by znamenalo meniť to, čo reálne kolo píše. Namiesto toho blok
na konci poistky ukončí kolo (`DFZ_TICK_EXPIRY_ONLY=1`), teda ešte pred dlhovou polovicou - a tou
jedinou časťou ticku, ktorá má právo napísať `TICK -> DEPLOYER - REQUEST`. Pod systemd timerom zástava
nastavená nie je, takže produkčné kolo je presne to, čo bolo. Testovací komplet navyše po každom
spustení porovná hash snímku channel-adresára (aktívny log, rotační súrodenci, `.lock`, `.tmp`)
s baseline a na vlastnej kópii dokáže, že si zmeny všimne - meranie ide po kópii, nie po skutočnom
adresári, ktorý je pre túto session nedostupný rovnako ako hostiteľské skripty. Channel je správny
terč opatrnosti aj preto, že `.gitignore` obsahuje `.fusion/`, čiže `git status` append nevidí.

**Kde bloky sú a kto ich vloží.** `docs/deploy/fusion-prod-redeploy-freeze-block.sh` (PART A =
definície a exit trap, PART B = ten jeden riadok pred strážou) a
`docs/deploy/fusion-deploy-debt-freeze-expiry-block.sh` (poistka, na úplný začiatok kola), komplet pod
`docs/deploy/tests/`: `bash docs/deploy/tests/run-tests.sh` spustí 125 tvrdení proti stubu, ktorý viaže
na 127.0.0.1 s systémom prideleným portom - `:4040` sa nebinduje, nezmrazuje ani sa naň nič nepripája.
Nameraný výsledok je `docs/deploy/tests/harness-run-20261128T0750Z.log` (`PASS=125 FAIL=0`).
Hostiteľské skripty patria operátorovi: agent nevidí do `/home/schindler/bin/`, preto inštaláciu vykoná
operátor jedným vložením do každého skriptu. Kým sa tak stane, platí stav pred touto zmenou - deployer
zmrazuje a uvoľňuje rukou a exspiráciu nikto nedrží. Dva existujúce tvary `freeze:` riadku (hore
čiarkovaný, nižšie bodkovaný stredovým bodom) táto karta nesjednocuje; zjednotenie je rozhodnutie
RUFU-1204. Watchdog-log má svoj vlastný rúrkový tvar, lebo je to iný artifact pre iného čitateľa.


### Čo freeze nerobí

Neruší merge, ktorý už beží (scheduler: "in-flight agents continue"). Freeze zastaví len NOVÉ merge —
merge, ktoré už beží, a opustené `running` riadky na otvorených kartách (RUFU-642 trieda) držia počítadlo
stále. Preto sa stráž merge in-flight **nezmení na monotónny úkon s konečnou dobou**: bound na to čakanie
dodáva blok `docs/deploy/fusion-prod-redeploy-window-block.sh` (RUFU-1305) — drain deadline plus odmietnutie
pri nerastúcom počte (`drain-not-monotonic`), nie samotný freeze.

### Povinný dôkaz o freeze v odpovedi

Odpoveď `DEPLOYED` aj `REFUSED` nesie obe hranice zmrazenia v gramatike vyššie („Gramatika odpovede“),
inak sa zmrazenie bez uvoľnenia nedá odlíšiť od normálneho stavu:

```text
- freeze: written=2026-11-23T15:47:50Z cleared=2026-11-23T16:05:12Z duration=1042 age=- stale=no via=enginePaused-settings
```

Ak clear nenastal, odpoveď to povie menom (`cleared=NONE` a `age` nad poistkou), pretože ticho o
nezrušenom freeze je tá istá chyba ako ticho o nezrušenom parku. Ak hranicu nikto neodmeral,
menuje ju (`written=ABSENT:marker-missing`) a pridá riadok `freeze-absence-evidence:` so všetkými
zdrojmi, ktoré skúšal. Improvizovaný tvar z `D-0019V` – `written=... · cleared=... · duration=...s ·
couz: ...` oddelený stredníkmi a bez `age`/`stale` – platný nie je; checker ho odmietne a je to
zámer: oddelovač, ktorého sa chytí človek, sa nechytí nástroj, a práve nástroj má túto záväznosť
udržať.

Kto to píše: blok `docs/deploy/fusion-handoff-reply-fields-block.sh` sa **zdrojuje v session, ktorá
odpoveď skladá**. Merané 2026-11-29T16:2xZ odpovede žiadny hostiteľský skript nepíše - jediný
channel-write v `~/bin` je `NEEDS-AGENT` záznam wrapperu (stav `OPEN-AGENT`, teda nie odpoveď) a
`handoff-deploy.sh`, ktorý wrapper na r. 552 menuje, na disku nie je. Autormi `D-…R` sú deployer
session, takže blok je knižnica a kotvy na hostiteľské skripty drží
`docs/deploy/INSTALL-RUFU-1204.md`; mapu pre predikátový list a pre oba hostitelské sejmy
(request strana detektora dlhu a zatváracia strana wrapperu) drží `docs/deploy/INSTALL-RUFU-1306.md`. Blok drží jednu autoritu pre channel zámok aj pre skladanie
oboch polí, takže writer, ktorý by si ich skladal sám, sa dopúšta druhej kópie pravidla, nie úspory.

Ak blok odpovedať odmietne - `dhr_refuse` je `record-not-found`, `claim-epoch-missing` alebo
`claim-expired` (claim starší ako `DHT_RECORD_TTL_S`, default 86400 s); od RUFU-1306 aj
`target-unresolvable` (target requestu nie je presne 40 hex znakov) a `predicate-unavailable`
(chýba list `docs/deploy/fusion-delivery-predicate.sh`, z ktorého blok skladá obsahový verdikt) -
odpoveď sa neskladá s vymyslenými číslami. Writer buď neodpovie vôbec a napíše `NEEDS-AGENT`, alebo odpovie s menovitou
absenciou oboch hraníc aj všetkých šiestich figúr (`written=ABSENT:claim-expired
cleared=ABSENT:claim-expired duration=- age=- stale=no` a každá figúra `measured:` na tom istom kóde),
lebo zanedbaná figúra je ticho a ticho nie je odmietnutie. Claim starší ako 24 h je takmer vždy
znamenie, že Request patrí inej lane: odpovedať naň znamená prevziať cudziu prácu.

## Po deploye: overovacia výbava (bez nej nie je DEPLOYED)

```bash
git -C /home/schindler/git/kb-worktrees/prod-deploy merge-base --is-ancestor <target-sha40> HEAD   # obsahuje target: ANO|NE
ls -l --time-style=+%Y-%m-%dT%H:%M:%S /home/schindler/git/kb-worktrees/prod-deploy/packages/cli/dist/bin.js
systemctl --user show fusion-engine.service -p MainPID -p ExecMainStartTimestamp
ss -ltnp | grep ':4040'                                              # NOVE pid
curl -s --max-time 10 http://localhost:4040/api/health               # status ok + engine available
```

<!--
FNXC:DeployHandoffClose 2026-12-20-14:54 (RUFU-1306):
D-0114L pomenoval mechanizmus slucky: rovnost `prod HEAD po == target` je pri pohyblivom trunku
skoro vzdy NE, takze request ostal v RETRY (19 zaznamov). Verdikt dorucenia je preto trojica s
menovitymi koncami: ANO zatvara, NE pomenuva chybajuce commity, UNRESOLVABLE pozastavuje request
pre cloveka - retry identifikator, ktory neexistuje, neopravi.
-->

Verdikt z prvého riadku vyššie je uzavretá trojica a každý ramen má svoj koniec:

- `ANO` - target je ancestorom produkčnej hlavy: request sa **zatvorí ako dodaný**, s pomenovaným
  `lag` (koľko commitov produkcia navyše). Ďalší recheck sa nerobí.
- `NE` - target sa dá zmerať, ale nie je ancestor: request zostáva otvorený a odpoveď pomenuje
  presne, čo chýba - `lag N` commitov, ktoré produkcia nemá.
- `UNRESOLVABLE` - target nie je git objekt (vyrobené, skrátené alebo inak zlé SHA): request sa
  označí `state: REFUSED` s kódom `target-unresolvable` a **pozastaví sa pre človeka**. Nikdy nie
  je dôvodom na ďalší retry - retry nemôže opraviť identifikátor, ktorý neexistuje.

- `/api/health` vie odpovedať ~5,5 s (spúšťa `taskIdIntegrity` inline). `--max-time` pod 10 s vyrobí
  falošný verdikt "daemon je mŕtvy". Smrť sa neoveruje jedným prázdnym telom, ale trojicou (pid držiaci
  port, jeho `etime`, `uptime` z health).

<!-- FNXC:EngineHeartbeat 2026-12-13-16:55 (RUFU-1185): the health loop contract for the out-of-repo watchdog. -->

- **Health loop nesmie spotrebúvať `engine.available` ako triggers reštartu enginu.** Skript
  `~/bin/fusion-prod-redeploy-on-landing.sh` a handoff tick žijú mimo tohto repozitára, teda ich
  správanie odtiaľto nie je overiteľné — táto veta je dokumentovaný kontrakt, nie meranie. Pole
  `engine.available` na `:4040` je jedna pozorovacia hodnota jedného hosta v jednom instante (od
  RUFU-1185 sa odvodzuje kontinuálne z dôkazov, ale stále je to pohľad dosky, nie enginu). Reštart
  enginu sa má rankiť výhradne na (a) `:4041/api/health` — health endpoincie samotného enginu — a
  (b) dôkaze o landingu (merge record / commit ancestry). Mäkký `engine.available:false` na `:4040`,
  kým `:4041/api/health` vráti 200, nie je dôvod na reštart: meraný 2026-11-23 tvar (flag false >45 min
  pri živom engine) spálil tri reštarty enginu za 40 min na zdravom procese.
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
   v prod worktree, volne GB, merge in-flight. Cokolvek z toho nesedi, prepis state na REFUSED a napisi,
   ktory guard odmietol a ake cisla si nameral.

   <!-- FNXC:MergeLivenessTiebreak 2026-12-01-19:34 (RUFU-1270, operator ruling 2026-12-01):
      Povodne znel tento krok "karty so statusom merging* a runnuce merge work itemy" a prave toto
      ocitanie sposilo odmietnutie D-0107 na `merge-in-flight-work=12`. Zmerane 2026-12-01T18:05Z:
      z tych 12 riadkov patrilo 11 kartam uz uzatvorenym v `done` (10 done/blocked, 1 done) a kazdy
      niesol lease `executor:<taskId>` bez ziveho procesu. Ochrana je spravna, predpoklad bol mrtvy:
      opusteny continuation nikto nezatvara, tak by guard odmietol kazdy dalsi deploy naveky. -->

   Kanonicky predikat "je merge skutocne v behu" ma jeden zdroj a nie je nim text tohto dokumentu.
   Repo zdrojom knižnice je `docs/deploy/fusion-merge-liveness-lib.sh` (RUFU-1305); na hostiteľa sa
   inštaluje na `$HOME/bin/lib/fusion-merge-liveness.sh` podľa `docs/deploy/INSTALL-RUFU-1305.md`.

   ```bash
   . "$HOME/bin/lib/fusion-merge-liveness.sh"
   merge_liveness_counts "$DATABASE_URL"   # MERGE_LIVE / MERGE_IGNORED / MERGE_IGNORED_IDS / MERGE_STATUS
   merge_liveness_note                     # tuto vetu napis do odpovede
   ```

   Pravidla, ktore tento predikat zakotvuje a ktore nesmie deployer obist vlastnou otazkou do DB:
   (a) pocet je vzdy `MERGE_LIVE`, nikdy nie sucet riadkov so `state='running'` na merge node;
   (b) riadky na karte v terminal lane bez procesu sa IGNORUJU a ich id sa vypisu do odpovede, nikdy nie
       ticho: karta v terminal lane ma merge dokonceny, tak jej running ridok je opusteny stav;
   (c) `MERGE_STATUS != measured` je NOT MEASURED a to je dovod REFUSED s tymto kodom, nie dovod hadat;
   (d) karta MIMO terminal lane si svoj running ridok drzi aj bez procesu (RUFU-642) a pre tento guard je
       to ziva fronta - demovat ho moze iba engine sweep `reconcile-expired-work-item-claims`, nie deployer.

   Bound na cakanie dodava blok `docs/deploy/fusion-prod-redeploy-window-block.sh` (RUFU-1305): odmietnutie
   je trvala epizóda v stavovom adresári (nie premenná v 3-minutovom procese). Po prekroceni jedneho z dvoch
   prahov (`DW_ESCAPE_AFTER_REFUSALS` default 20, asi 60 min pri 3-min kadencii, `DW_ESCAPE_AFTER_AGE_S`
   default 10800 s = 3 h) stráz prepne na užšiu pozitívnu podmienku dôkazu (registračné okno dvoch odberov,
   alebo dôkaz o landingu) a VŽDY zapíše, ktorý predikát rozhodol. `MERGE_STATUS != measured` zostáva
   pomenovaným odmietnutím, ktoré nikdy neposúva únik smerom k uvoľneniu.

   Slovník stavov, ktoré takáto odpoveď nesie: `merge-busy` (živá fronta pod oboma prahmi, epizóda sa
   počíta), `merge-not-measured` (`MERGE_STATUS != measured`, jeden z uzavretých dôvodov knižnice),
   `drain-not-monotonic` (počet medzi odbermi stúpal, menuje nové id), `freeze-ownership-lost` (marker
   zmenil majiteľa počas drainu), `drain-deadline-exceeded` (drain prekročil deadline, log menuje živé id
   s vekom každého riadku), `escape-proof-failed` (únik sa spustil, užšia podmienka zlyhala, počet
   zostáva zachovaný). REFUSED odpoveď menuje, ktorý z týchto kódov stráž vypísala — čakanie má meno
   a bound, nie je to neurčité čakanie bez konca.

3b. Freeze okna (povinne, tesne pred aktivaciou): napis PUT /api/settings s {"enginePaused": true}
   (project scope, daemon token) a zaznamenal vek zamrazenia do
   /home/schindler/fusion-watchdogs/deploy-freeze/state (FREEZE_SINCE=<ISO>, FREEZE_FOR=<ID zaznamu>).
   Potom pockaj, kym merge in-flight klesne na nulu pomocou bloku
   `docs/deploy/fusion-prod-redeploy-window-block.sh` (RUFU-1305). Freeze nerusi beziaci merge, len
   nedovoli zacat novy — opusteny running riadok na otvorenej karte (RUFU-642 trieda, ktoru menuje
   pravidlo (d)) moze drzat pocitadlo stale. Drain preto bounds deadline (`DW_DRAIN_DEADLINE_S`, default
   900 s) a odmietnutie pri nerastucom pocte (`drain-not-monotonic`), nie slub o konecnej dobe.
   Zmrazenie VYMAZ (enginePaused false) na kazdej vystupnej ceste,
   teda aj pri REFUSED, neuspesnom buildi a zlyhanej health smycke. Nikdy nepouzivaj
   POST /api/projects/:id/pause (to je stop, nie freeze) a nikdy nepouzivaj globalPause.
4. Pre DEPLOY je schvalena cesta (resolve beh z primary checkoutu /home/schindler/git/Fusion, nie z prod
   worktree — alat je sledovany subor repozitora):
     node scripts/prod-redeploy-marker.mjs --resolve
     TASK_ID=<karta> bash -c '/home/schindler/bin/fusion-prod-redeploy-on-landing.sh'
   Prvy riadok NIE je formalita: povie, ktoru ACTIVATE cestu ta straz SKUTOCNE cita - vycitanu z
   vlastneho prostredia unitky, nie z Tvojho TASK_ID. Ak odmietne (rc 1 alebo 2), tak sa to neriesi:
   REFUSED s oboma cestami, ktore vypisal, a ziadny mkdir, ziadna naprava. Ak potrebujes poziadavok
   zapisat sam, pouzij `--write --tip <40-hex>` prave na cestu z prveho riadku; nastroj ti to sam
   nespravi (nedokaze ani vytvorit chybajuci adresar) a riadok `activation-request:` vypise len pri
   prijatom zapise - ten riadok potom patri do Tvojej odpovede D-...R. Zaznam REQUEST musi v kanali
   existovat SKOR, ako sa zacne pisat marker: poradie sa neda otocit, lebo marker bez rozhodnutia je
   aktivacia bez vlastnika.
   (druhy riadok meria guardy, robi ff-only, build, restart enginu, restart dashboardu, health smycku a
   sam si pise log do /home/schindler/fusion-watchdogs/<karta>-prod-redeploy/). Beh trva 10+ minut, daj
   prikazu strop 2400 s. Ak karta nema merge_details.commitSha, NIE je to tvoja cesta: REFUSED s dovodom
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
   tak, že sa záznamy delia po `## D-` a hľadá sa záznam s `target: main@<tip>` v stave `OPEN`. Target
   sa menuje ako nemenný plný 40-znakový SHA (`main@<40-hex>`), nie 12-znakový skrat – checker ho inak
   odmietne pravidlom `target-sha-not-40`. A tick nesmie znovu otvoriť target, pre ktorý už odpoveď
   tvrdila obsah (`obsahuje target: <sha> ANO`): také znovuotvorenie je `re-request-after-contained`.
2. **Jednotkou dlhu je commit, nie karta.** Guard `fusion-prod-redeploy-on-landing.sh` viaže oprávnenie
   nasadiť na `merge_details.commitSha` karty, čo deployer odhalil ako obojsmerne nesprávne (D-0001R notes 2):
   odmietne obsah, ktorý preukázateľne na `main` je, a je splniteľný pomenovaním inej landed karty. Detektor
   preto počíta `git rev-list --count prod..main` a nikdy sa neptá na kartu.
3. **Nenasadzuje.** Nestavia, nerobí merge, nereštartuje, nepublishuje, netlačí. To zostáva deployerovi.
4. **Drží exspiráciu freeze.** Ak existuje marker `/home/schindler/fusion-watchdogs/deploy-freeze/state`,
   jeho `FREEZE_SINCE` je starší ako 45 minút a `enginePaused` je stále `true`, tick freeze zruší, marker
   zmaže a nahlási to operátorovi jednou správou. Tri ramená navyše, bez ktorých by poistka zlyhala
   ticho: nedá sa prečítať nastavenie (chyba, timeout, 503 `engine-starting`) — tick nič nenapíše a marker
   ponechá, lebo ďalšie kolo skúsi znova; `FREEZE_SINCE` nie je platný dátum — tick tiež nič nepíše, ale
   raz povie operátorovi, že freeze nevie zaradiť; a hodnota už je `false` — marker zmizne bez správy,
   lebo zmrazenie už neprebieha. Za tú istú epizódu správa prejde najviac raz - jej kľúč drží
   `notify-stamp` v adresári markera, nie marker sám. Testovacie kolo zastaví práve tu, pred dlhovou
   polovicou (`DFZ_TICK_EXPIRY_ONLY=1`), takže nikdy nenapíše REQUEST. Bez markeru sa
   tick pause nedotkne, ani keď ju vidí. Jediná výnimka z "tick nesiahne na produkciu": tu nejde o
   nasadenie, ale o zrušenie stavu, ktorý sám o sebe nemá vlastníka.

Oba mechanizmy tohto bodu sú napísané a odskúšané proti stubu daemona (RUFU-1187, sekcia
"Implementácia freeze a poistky" vyššie). Hostiteľské skripty ale žijú mimo worktree, do ktorej
agent vidí, takže posledným krokom je jedno vloženie, ktoré vykoná operátor. Kým sa nevykoná,
platí naďalej rukou plnený režim: deployer zmrazí pred guardom a uvoľní na výstupe, a exspiráciu
nikto nedrží — presne ten rizikový stav, ktorému má poistka zabrániť.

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

## Zdrojový stamp bundle a deploy cesta (RUFU-1184)

Redeploy skript `~/bin/fusion-prod-redeploy-on-landing.sh` žije mimo tohto repozitára a táto karta ho
nemení. Nové varovanie launcheru (`stale-bundle-source-stamp` na stderr pri spustení CLI zo zdrojového
checkoutu) hovorí oneskorenému **zdrojovému checkoutu**, nie nasadenej doske: deployovaný strom bol v Čase
zakladania karty nameraný ako čistý, a published inštalácia (bez `.git` Fusion workspace) varovanie
nikdy nevidí.
