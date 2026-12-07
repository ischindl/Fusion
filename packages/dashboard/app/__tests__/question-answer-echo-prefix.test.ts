import { describe, expect, it } from "vitest";
import { QUESTION_ANSWER_ECHO_PREFIX } from "@fusion/core";
import { formatQuestionAnswer, type ChatQuestion } from "../utils/parseQuestionToolCall";

/*
FNXC:OutsideWorkflowClosure 2026-12-07-08:20:
`proveOperatorChatCarry` refuses a card-composed answer body because its words may be an AGENT-authored
option label ratified by a click (RUFU-1270, measured row msg-f04672c8) while accepting a sentence the
operator typed himself (measured row msg-960323cb). The two shapes are separated by ONE literal — the
prefix this client glues in front of every composed answer — and that literal now lives in two packages.
This test is the pin that keeps them one fact: an edit to the writer's composition that drops or changes the
echo would silently turn composed card answers into hand-typed orders in the closure classifier, and lint,
typecheck and build all stay green when that happens.
*/
const question: ChatQuestion = {
  id: "q-close",
  type: "single_select",
  question: "Ako mam zavriet RUFU-1300?",
  options: [{ label: "zavri RUFU-1300" }],
};

describe("formatQuestionAnswer echo prefix", () => {
  it("composes every answer with the prefix the closure classifier refuses on", () => {
    const composed = formatQuestionAnswer([question], { "q-close": "zavri RUFU-1300" });
    expect(composed.startsWith(QUESTION_ANSWER_ECHO_PREFIX)).toBe(true);
    /* And the answer text alone, which is what an option label contributes, never carries it. */
    expect("zavri RUFU-1300".includes(QUESTION_ANSWER_ECHO_PREFIX)).toBe(false);
  });
});
