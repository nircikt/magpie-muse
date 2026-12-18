// What gets typed into the page: long turns keep both ends, and trimming never separates a tool
// call from the result that answers it.
import test from "node:test"
import assert from "node:assert/strict"
import { buildPrompt, MAX_PROMPT_CHARS } from "../engine/prompt.mjs"

const HEAD = "HEAD-MARKER-7f3a"
const TAIL = "TAIL-MARKER-9c1d"

test("a 500k-character message keeps its first and last words", () => {
  const content = HEAD + "a".repeat(500_000) + TAIL
  const { full } = buildPrompt([{ role: "user", content }])
  assert.ok(full.length <= MAX_PROMPT_CHARS + 500, `full is ${full.length} chars, over the ${MAX_PROMPT_CHARS} budget`)
  assert.ok(full.includes(HEAD), "the start of the message survives the trim")
  assert.ok(full.includes(TAIL), "the end of the message survives the trim")
})

test("one oversized turn keeps both ends at any budget", () => {
  const content = HEAD + "x".repeat(5000) + TAIL
  const { full } = buildPrompt([{ role: "user", content }], { maxChars: 1000 })
  assert.ok(full.length < content.length / 2, `full is ${full.length} chars, message ${content.length}`)
  assert.ok(full.includes(HEAD), "the start of the turn survives")
  assert.ok(full.includes(TAIL), "the end of the turn survives")
})

test("trimming 60 tool-call pairs never leaves a tool result without its call", () => {
  const messages = [{ role: "system", content: "SYSTEM" }]
  for (let i = 0; i < 60; i++) {
    messages.push({
      role: "assistant",
      content: `step-${i}`,
      tool_calls: [{ id: `call-${i}`, type: "function", function: { name: "shell", arguments: JSON.stringify({ command: `run-${i}` }) } }],
    })
    messages.push({ role: "tool", tool_call_id: `call-${i}`, content: `result-${i}\n${"y".repeat(120)}` })
  }
  messages.push({ role: "user", content: "final question" })

  const { full, turns } = buildPrompt(messages, { maxChars: 6000 })
  assert.equal(turns, 121)
  assert.ok(full.length <= 6000 + 500, `full is ${full.length} chars, over the 6000 budget`)

  const blocks = full.split("\n\n")
  const firstTool = blocks.findIndex((block) => block.startsWith("用户：\n【工具执行结果"))
  assert.ok(firstTool !== -1, "some tool result survived the trim")
  assert.ok(firstTool > 0, `the first kept tool result has no turn before it: ${blocks[firstTool]?.slice(0, 120)}`)
  const owner = blocks[firstTool - 1]
  assert.ok(owner?.startsWith("助手："), `the turn before the first tool result is ${JSON.stringify(owner?.slice(0, 60))}`)
  const index = blocks[firstTool].match(/result-(\d+)/)?.[1]
  assert.ok(index !== undefined, "the kept tool result names its call")
  assert.ok(owner.includes(`step-${index}\n`), `the turn before result-${index} is not its own call: ${owner.slice(0, 200)}`)

  for (let i = 0; i < blocks.length; i++) {
    if (!blocks[i].startsWith("用户：\n【工具执行结果")) continue
    let j = i - 1
    while (j >= 0 && blocks[j].startsWith("用户：\n【工具执行结果")) j--
    assert.ok(j >= 0 && blocks[j].startsWith("助手："), `block ${i} is an orphan tool result: ${blocks[i].slice(0, 120)}`)
    const id = blocks[i].match(/result-(\d+)/)?.[1]
    assert.ok(blocks[j].includes(`step-${id}\n`), `result-${id} follows the wrong assistant turn: ${blocks[j].slice(0, 200)}`)
  }
})

test("last carries only what came after the final assistant turn", () => {
  const { full, last } = buildPrompt([
    { role: "system", content: "SYSTEM-MARK" },
    { role: "user", content: "first-user" },
    { role: "assistant", content: "first-assistant" },
    { role: "user", content: "second-user" },
    { role: "assistant", content: "second-assistant" },
    { role: "user", content: "final-user" },
  ])
  assert.equal(last.trim(), "final-user")
  for (const older of ["first-user", "first-assistant", "second-user", "second-assistant"]) {
    assert.ok(!last.includes(older), `${older} leaked into last: ${JSON.stringify(last)}`)
  }
  assert.ok(full.includes("first-user") && full.includes("second-assistant"), "full still holds the older turns")
})

test("last keeps the tool results that answer the final assistant turn", () => {
  const { last } = buildPrompt([
    { role: "user", content: "start" },
    { role: "assistant", content: "calling", tool_calls: [{ id: "call-1", type: "function", function: { name: "shell", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call-1", content: "first-output" },
    { role: "tool", tool_call_id: "call-1", content: "second-output" },
  ])
  assert.ok(!last.includes("start"), `last reaches back past the final assistant turn: ${JSON.stringify(last)}`)
  assert.ok(last.includes("first-output") && last.includes("second-output"), `last: ${JSON.stringify(last)}`)
})

test("the system text is in full once and never in last", () => {
  const system = "SYSTEM-ONLY-ONCE-2b7c"
  const { full, last } = buildPrompt([
    { role: "system", content: system },
    { role: "user", content: "hello" },
    { role: "assistant", content: "hi" },
    { role: "user", content: "again" },
  ])
  const times = full.split(system).length - 1
  assert.equal(times, 1, `system appears ${times} times in full`)
  assert.ok(!last.includes(system), "system is not resent as the last turn")
})
