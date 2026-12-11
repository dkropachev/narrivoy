package com.bluegrain.narrivoy

import org.junit.Assert.*
import org.junit.Test
import org.json.JSONObject

class SceneTest{
 private fun book()=Book.parse(JSONObject(javaClass.getResource("/fixture.json")!!.readText()))
 @Test fun everyWordHasTheCorrectSceneInEveryEdition(){val b=book();for(e in b.editions.values)for(p in e.passages)for(w in p.words){val state=sceneState(b,e,(w.start+w.end)/2,false);assertEquals(p.sceneId,state.scene.id);assertEquals(w.id,state.activeWord)}}
 @Test fun rewindingRestoresDoorWithoutPlayingAnEventQueue(){val b=book();val e=b.editions["en"]!!;val initial=sceneState(b,e,4800,false);assertEquals(.3f,initial.layers[0].progress,.001f);sceneState(b,e,11000,false);assertEquals(initial,sceneState(b,e,4800,false));assertFalse(sceneState(b,e,4200,false).layers[0].active)}
 @Test fun silentReadingAndReducedMotionProduceFinalCompositions(){val b=book();val e=b.editions["ru"]!!;val silent=sceneState(b,e,0,true,"s2");assertEquals("s2",silent.scene.id);assertNull(silent.activeWord);assertEquals(1f,silent.layers[0].progress);assertEquals(1f,sceneState(b,e,8500,true).layers[0].progress)}
 @Test fun malformedWordReferencesCannotBeInstalled(){val raw=JSONObject(javaClass.getResource("/fixture.json")!!.readText());raw.getJSONObject("editions").getJSONObject("en").getJSONArray("cues").getJSONObject(0).put("wordId","missing");assertThrows(Exception::class.java){Book.parse(raw)}}
 @Test fun narratorSelectionUsesItsOwnClockAndKeepsWordIdentity(){
  val b=book();val base=b.editions.getValue("ru")
  val alternative=Narration("other","Other","","audio/other.wav",base.duration*2,base.words.map{NarrationWord(it.id,it.start*2,it.end*2)})
  val e=base.copy(narrations=listOf(alternative)).narration("other")
  val word=base.words[5]
  assertEquals("audio/other.wav",e.audio);assertEquals(base.words.map{it.text},e.words.map{it.text})
  assertEquals(word.id,sceneState(b,e,word.start*2,false).activeWord)
  assertEquals(word.start*2,remapNarrationPosition(base,e,word.start))
 }
 @Test fun malformedAlternativeTimingsCannotBeInstalled(){
  val raw=JSONObject(javaClass.getResource("/fixture.json")!!.readText());val e=raw.getJSONObject("editions").getJSONObject("ru")
  e.put("narrations",org.json.JSONArray().put(JSONObject().put("id","other").put("title","Other").put("audio","audio/other.wav").put("duration",12000).put("alignment","mfa").put("transcriptVerified",true).put("words",org.json.JSONArray().put(JSONObject().put("id","wrong").put("start",0).put("end",100)))))
  assertThrows(Exception::class.java){Book.parse(raw)}
 }

}
