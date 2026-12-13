package com.bluegrain.narrivoy

import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.*
import androidx.lifecycle.ViewModelProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class OfflineReaderTest{
 @get:Rule val compose=createAndroidComposeRule<MainActivity>()
 private fun model()=ViewModelProvider(compose.activity)[ReaderModel::class.java]
 private fun installed():InstalledBook{
  compose.waitUntil(120000){model().ui.value.installed.isNotEmpty()}
  val model=model()
  val book=model.ui.value.installed.first()
  compose.runOnIdle{
   model.ui.value.voiceSetupBook?.let{pending->
    val primary=pending.book.editions.getValue(model.ui.value.settings.language).voices.first()
    model.selectNarration(pending,primary.id)
   }
   val prefs=compose.activity.getSharedPreferences("reader",0).edit()
   for((language,edition) in book.book.editions){
    prefs.putString("narration:${book.book.id}:$language",edition.voices.first().id)
   }
   prefs.apply()
  }
  return book
 }
 @Test fun aWholeEnglishAndRussianPlaybackOffline(){
  val book=installed();val model=model()
  for(lang in listOf("en","ru")){
   compose.runOnUiThread{model.settings(model.ui.value.settings.copy(language=lang,narration=true,autoScroll=true,reducedMotion=false,speed=2f));model.open(book);model.seek(0);model.playPause()}
   compose.waitUntil(10000){model.ui.value.playing}
   val edition=book.book.editions[lang]!!
   compose.waitUntil(edition.duration/2+20000){var ended=false;compose.runOnUiThread{ended=model.player.playbackState==androidx.media3.common.Player.STATE_ENDED};ended}
   compose.runOnUiThread{assertNull(model.player.playerError);assertTrue(model.ui.value.position>=edition.duration-200);assertEquals("s6",sceneState(book.book,edition,model.ui.value.position,false).scene.id);model.closeBook()}
  }
 }
 @Test fun bLookupPauseResumeSeekAndLanguageProgress(){
  val book=installed();val model=model();val edition=book.book.editions["en"]!!;val word=edition.passages[2].words[5]
  compose.runOnUiThread{model.settings(model.ui.value.settings.copy(language="en",narration=true,speed=1f));model.open(book);model.seek(word.start);model.playPause()}
  compose.waitUntil(5000){model.ui.value.playing}
  compose.runOnUiThread{model.lookup(word)}
  compose.onNodeWithText(word.text,useUnmergedTree=true).assertExists()
  compose.runOnUiThread{assertFalse(model.player.playWhenReady);model.closeLookup();assertTrue(model.player.playWhenReady);assertTrue(kotlin.math.abs(model.player.currentPosition-(word.start-2000).coerceAtLeast(0))<300);model.background();model.lookup(word);model.closeLookup();assertFalse(model.player.playWhenReady)}
  compose.runOnUiThread{model.seek(70000);model.settings(model.ui.value.settings.copy(language="ru"));model.seek(35000);model.settings(model.ui.value.settings.copy(language="en"));assertEquals(70000L,model.player.currentPosition)}
  for(time in listOf(1000L,85000L,30000L,120000L,500L))compose.runOnUiThread{model.seek(time);assertEquals(time.coerceAtMost(edition.duration),model.player.currentPosition)}
  compose.runOnUiThread{model.settings(model.ui.value.settings.copy(narration=false,reducedMotion=true));model.visible("s5");assertEquals("s5",sceneState(book.book,edition,0,true,model.ui.value.visiblePassage).scene.id);model.saveProgress()}
 }
 @Test fun cTruncatedPackageCannotReplaceInstalledBook(){val current=installed();val bad=File(compose.activity.cacheDir,"interrupted.bookpack").also{it.writeText("PK interrupted")};assertThrows(Exception::class.java){model().store.install(bad)};assertEquals(current.book.id,model().store.installed().first().book.id);bad.delete()}
 @Test fun dSilentReadingFollowsScrolledPassageAndFreezesMotion(){val book=installed();val model=model();compose.runOnUiThread{model.settings(model.ui.value.settings.copy(language="en",narration=false,reducedMotion=true));model.open(book);model.visible("s1")};compose.onNodeWithTag("passages").performScrollToIndex(5);compose.waitUntil(5000){model.ui.value.visiblePassage=="s6"};compose.runOnUiThread{assertFalse(model.player.playWhenReady);val e=book.book.editions["en"]!!;val still=sceneState(book.book,e,model.ui.value.position,true,model.ui.value.visiblePassage);assertEquals("s6",still.scene.id);assertEquals(1f,still.layers.first().progress);model.saveProgress()}}
}
