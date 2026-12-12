import test from "node:test"
import assert from "node:assert/strict"
import {matchesPublicationQA,qaPublicationMarker} from "../project.mjs"
test("publication QA must be owned and bound to the exact verified commit",()=>{
  const job={branch:"feature/STR-1",proof:{head:"a".repeat(40)}},mr={iid:12}
  const header="Проверка MR !12 (feature/STR-1)\n\n"
  const comment=body=>({authorId:42,body})
  const marker=qaPublicationMarker(job)
  assert.equal(matchesPublicationQA(comment(header+"old QA"),42,mr,job),false)
  assert.equal(matchesPublicationQA(comment(header+"Autopilot-Commit: "+"b".repeat(40)),42,mr,job),false)
  assert.equal(matchesPublicationQA(comment(header+"prefix "+marker),42,mr,job),false)
  assert.equal(matchesPublicationQA(comment(header+marker+" extra"),42,mr,job),false)
  assert.equal(matchesPublicationQA(comment(header+"tests passed\n"+marker),42,mr,job),true)
  assert.equal(matchesPublicationQA(comment((header+marker).replace(/\n/g,"\r\n")),42,mr,job),true)
  assert.equal(matchesPublicationQA({authorId:43,body:header+marker},42,mr,job),false)
  assert.equal(matchesPublicationQA(comment(header+marker),42,{iid:13},job),false)
  assert.throws(()=>qaPublicationMarker({proof:{head:"invalid"}}),/Missing verified/)
})
