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
}
