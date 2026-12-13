package com.bluegrain.narrivoy

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.test.core.app.ActivityScenario
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStore
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.json.JSONObject
import java.io.File

@RunWith(AndroidJUnit4::class)
class LibraryUiTest {
 @get:Rule val compose=createAndroidComposeRule<MainActivity>()
 private fun model()=ViewModelProvider(compose.activity)[ReaderModel::class.java]
 private fun installed():InstalledBook {
  compose.waitUntil(120000){model().ui.value.installed.isNotEmpty()}
  return model().ui.value.installed.first().also{
   compose.runOnIdle{
    val model=model()
    model.ui.value.voiceSetupBook?.let{pending->
     val primary=pending.book.editions.getValue(model.ui.value.settings.language).voices.first()
     model.selectNarration(pending,primary.id)
    }
   }
  }
 }
 private fun sidePull(left:Boolean=false,y:Float=.5f){
  compose.onNodeWithTag("settings-gesture").performTouchInput{
   val start=Offset(if(left)36f else width-36f,y*height)
   swipe(start,start+Offset(if(left)220f else -220f,0f),450)
  }
 }
 private fun closeHub(){compose.onNodeWithText(compose.activity.getString(R.string.back_reading)).performClick();compose.onNodeWithTag("books-family-screen").assertDoesNotExist()}
 @Test fun cachedBookIsReadyOnActivityCreation(){
  val book=installed()
  compose.runOnUiThread{
   val store=ViewModelStore()
   try{
    val fresh=ViewModelProvider(store,ViewModelProvider.AndroidViewModelFactory.getInstance(compose.activity.application))[ReaderModel::class.java]
    assertTrue(fresh.ui.value.installed.any{it.book.id==book.book.id})
    assertFalse(compose.activity.cacheDir.listFiles().orEmpty().any{it.extension=="bookpack"})
   }finally{store.clear()}
  }
 }
 @Test fun sidePullOpensFullScreenFromEitherEdgeAndKeepsReadingState(){
  val book=installed()
  for(reading in listOf(false,true))for(left in listOf(false,true))for(y in listOf(.2f,.5f,.8f)){
   compose.runOnUiThread{if(reading)model().open(book)else model().closeBook()}
   sidePull(left,y)
   compose.onNodeWithTag("books-family-screen").assertIsDisplayed()
   compose.onNodeWithText(compose.activity.getString(R.string.preferences)).assertIsDisplayed()
   compose.onNodeWithTag("bookshop-screen").assertDoesNotExist()
   compose.onNodeWithTag("narration-panel").assertDoesNotExist()
   closeHub()
   compose.runOnUiThread{assertEquals(reading,model().ui.value.opened!=null)}
  }
 }
 @Test fun bookshopOpensFromBooksAndReturnsWithoutOpeningSettings(){
  val book=installed()
  val title=book.book.editions.getValue(model().ui.value.settings.language).title
  compose.onNodeWithText(title).assertIsDisplayed()
  compose.onNodeWithTag("open-bookshop").assertIsDisplayed().performClick()
  compose.onNodeWithTag("bookshop-screen").assertIsDisplayed()
  compose.onNodeWithTag("books-family-screen").assertDoesNotExist()
  compose.onNodeWithText(compose.activity.getString(R.string.credits_title)).assertDoesNotExist()
  compose.onNodeWithText(compose.activity.getString(R.string.membership_title)).assertDoesNotExist()
  compose.onNodeWithTag("bookshop-back").performClick()
  compose.onNodeWithTag("open-bookshop").performClick()
  compose.onNodeWithTag("bookshop-screen").assertIsDisplayed()
  compose.runOnIdle{compose.activity.onBackPressedDispatcher.onBackPressed()}
  compose.onNodeWithTag("bookshop-screen").assertDoesNotExist()
  compose.onNodeWithText(title).assertIsDisplayed()
  if(BuildConfig.BACKEND_URL.isBlank()){
   compose.onNodeWithTag("open-bookshop").performClick()
   val search=compose.onNodeWithTag("bookshop-search")
   search.performTextInput("no-such-title")
   search.performImeAction()
   compose.onNodeWithText(compose.activity.getString(R.string.shop_no_results)).assertIsDisplayed()
   compose.onNodeWithText(compose.activity.getString(R.string.shop_clear_search)).performClick()
   compose.onNodeWithText(compose.activity.getString(R.string.shop_all_types)).performClick()
   compose.onNodeWithText(compose.activity.getString(R.string.shop_type_novels)).performClick()
   compose.onNodeWithText(compose.activity.getString(R.string.shop_no_results)).assertIsDisplayed()
   compose.onNodeWithText(compose.activity.getString(R.string.shop_clear_filters)).performClick()
   compose.onNodeWithText(compose.activity.getString(R.string.shop_preview)).performClick()
   val sample=book.book.editions.getValue(model().ui.value.settings.language).passages.first()
   compose.onNodeWithText(sample.title).assertIsDisplayed()
   compose.onNodeWithTag("bookshop-back").performClick()
   compose.onNodeWithText(compose.activity.getString(R.string.shop_read_book)).performClick()
   compose.onNodeWithTag("open-bookshop").assertDoesNotExist()
   compose.runOnIdle{assertEquals(book.book.id,model().ui.value.opened?.book?.id)}
  }
 }
 @Test fun bottomPullOpensNarrationAndPlaybackWorks(){
  val book=installed()
  compose.runOnUiThread{model().settings(model().ui.value.settings.copy(narration=true));model().open(book)}
  compose.onNodeWithTag("settings-gesture").performTouchInput{
   val start=Offset(width/2f,height-140f)
   swipe(start,start+Offset(0f,-300f),450)
  }
  compose.onNodeWithTag("narration-panel").assertIsDisplayed()
  compose.onNodeWithTag("books-family-screen").assertDoesNotExist()
  compose.onNodeWithText(compose.activity.getString(R.string.done)).performClick()
  compose.onNodeWithTag("narration-panel").assertDoesNotExist()
  compose.onNodeWithTag("narration-transport").assertIsDisplayed()
  compose.onNodeWithText(compose.activity.getString(R.string.play)).performClick()
  compose.waitUntil(5000){model().ui.value.playing}
  compose.onNodeWithContentDescription(compose.activity.getString(R.string.position)).performTouchInput{
   swipe(Offset(width*.9f,centerY),Offset(width*.4f,centerY),350)
  }
  compose.onNodeWithTag("books-family-screen").assertDoesNotExist()
  compose.onNodeWithTag("narration-panel").assertDoesNotExist()
  compose.onNodeWithContentDescription(compose.activity.getString(R.string.narration_speed)).performClick()
  compose.onNode(hasText("1.5×") and hasAnyAncestor(isPopup())).performClick()
  compose.runOnUiThread{assertEquals(1.5f,model().ui.value.settings.speed);assertTrue(model().ui.value.playing);assertEquals(book.book.id,model().ui.value.opened?.book?.id);model().background()}
 }
 @Test fun appLanguagePersistsWithoutChangingBookLanguages(){
  installed()
  val before=model().ui.value.settings
  sidePull()
  compose.onNodeWithText(compose.activity.getString(R.string.preferences)).performClick()
  try{
   compose.onNodeWithTag("ui-language-ru").performClick()
   compose.waitUntil(5000){compose.activity.resources.configuration.locales[0].language=="ru"}
   compose.onNodeWithText("Язык приложения").assertIsDisplayed()
   compose.runOnUiThread{assertEquals(before.language,model().ui.value.settings.language);assertEquals(before.explanation,model().ui.value.settings.explanation)}
   compose.activityRule.scenario.recreate()
   compose.onNodeWithText("Язык приложения").assertIsDisplayed()
  }finally{
   compose.onNodeWithTag("ui-language-en").performClick()
   compose.waitUntil(5000){compose.activity.resources.configuration.locales[0].language=="en"}
  }
 }
 @Test fun changedRecordingMigratesSavedWordPositionAfterInterruptedInstall(){
  val original=installed()
  val context=compose.activity
  val root=File(context.filesDir,"books")
  val id="migration-fixture"
  val oldDir=File(root,"$id-v1-old").also{it.mkdirs()}
  val newDir=File(root,"$id-v2-new").also{it.mkdirs()}
  val pointer=File(root,"$id.pointer")
  val prefs=context.getSharedPreferences("reader",0)
  try{
   val old=JSONObject(File(original.directory,"book.json").readText()).put("id",id).put("version",1)
   for(language in listOf("es","en","ru"))old.getJSONObject("editions").getJSONObject(language).remove("narratorId")
   val oldEn=old.getJSONObject("editions").getJSONObject("en")
   val times=org.json.JSONArray()
   for(p in oldEn.getJSONArray("passages").objects())for(w in p.getJSONArray("words").objects())times.put(JSONObject().put("id",w.getString("id")).put("start",w.getLong("start")*2).put("end",w.getLong("end")*2))
   oldEn.put("narrations",org.json.JSONArray().put(JSONObject().put("id","removed").put("title","Removed narrator").put("audio","audio/removed.wav").put("duration",oldEn.getLong("duration")*2).put("alignment","mfa").put("transcriptVerified",true).put("words",times)))
   File(oldDir,"book.json").writeText(old.toString())
   val updated=JSONObject(old.toString()).put("version",2)
   for(language in listOf("es","en","ru")){
    val e=updated.getJSONObject("editions").getJSONObject(language)
    e.remove("narrations");e.put("duration",e.getLong("duration")*4)
    for(p in e.getJSONArray("passages").objects())for(w in p.getJSONArray("words").objects()){
     w.put("start",w.getLong("start")*4);w.put("end",w.getLong("end")*4)
    }
   }
   File(newDir,"book.json").writeText(updated.toString())
   // Simulate the verified installation pointer moving before bookmark migration.
   pointer.writeText(newDir.name)
   prefs.edit().putInt("progressVersion:$id",1).putLong("position:$id:en",12000).putString("narration:$id:en","removed").commit()
   compose.runOnUiThread{
    val store=ViewModelStore()
    try{
     val fresh=ViewModelProvider(store,ViewModelProvider.AndroidViewModelFactory.getInstance(context.application))[ReaderModel::class.java]
     assertTrue(fresh.ui.value.installed.any{it.book.id==id})
     assertEquals(24000L,prefs.getLong("position:$id:en",0))
     assertEquals(2,prefs.getInt("progressVersion:$id",0));assertEquals("default",prefs.getString("narration:$id:en",null))
    }finally{store.clear()}
   }
  }finally{
   pointer.delete();oldDir.deleteRecursively();newDir.deleteRecursively()
   prefs.edit().remove("progressVersion:$id").remove("position:$id:en").remove("narration:$id:en").commit()
   compose.runOnUiThread{model().reload()}
  }
 }

 @Test fun namedNarrationsSwitchInPlaceAndRememberTheSelection(){
  val book=installed();val originalSettings=model().ui.value.settings
  val base=book.book.editions.getValue("ru")
  val vivid=base.narrations.first{it.id=="vivid-storyteller"}
  val grounded=base.narrations.first{it.id=="grounded-storyteller"}
  val word=base.passages[1].words[10]
  val preferenceKey="narration:${book.book.id}:ru"
  val prefs=compose.activity.getSharedPreferences("reader",0)
  val savedNarrator=prefs.getString(preferenceKey,null)
  try{
   compose.runOnUiThread{
    model().closeBook()
    prefs.edit().putString(preferenceKey,"ru-grigory-lively").commit()
    model().settings(originalSettings.copy(language="ru",narration=true));model().open(book)
    assertEquals("default",model().ui.value.narrationId)
    model().seek(word.start)
   }
   compose.onNodeWithTag("narrator-setup").assertIsDisplayed()
   compose.onNodeWithTag("narrator-setup-voices").performScrollToKey(vivid.id)
   compose.onNodeWithTag("setup-voice-${vivid.id}").performClick()
   compose.onNodeWithTag("confirm-narrator").performClick()
   compose.onNodeWithTag("settings-gesture").performTouchInput{val start=Offset(width/2f,height-140f);swipe(start,start+Offset(0f,-300f),450)}
   compose.onNodeWithTag("narrator-picker").assertTextContains(vivid.title)
   compose.runOnUiThread{
    assertEquals(vivid.words.first{it.id==word.id}.start,model().ui.value.position)
    assertFalse(model().player.playWhenReady)
   }
   compose.onNodeWithTag("narrator-picker").performClick()
   val switchVoice=compose.onNodeWithTag("narrator-${grounded.id}").fetchSemanticsNode().config[SemanticsActions.OnClick].action!!
   compose.runOnUiThread{model().playPause()}
   compose.waitUntil(15000){model().ui.value.playing}
   // Playback moves the playhead continuously, so invoke the menu action without waiting for Compose to idle.
   InstrumentationRegistry.getInstrumentation().runOnMainSync{
    assertTrue(switchVoice())
    assertTrue(model().player.playWhenReady)
    assertTrue(model().player.currentMediaItem!!.localConfiguration!!.uri.path!!.endsWith(grounded.audio))
    model().player.pause()
   }
   compose.onNodeWithTag("narrator-picker").assertTextContains(grounded.title)
   compose.runOnUiThread{
    model().closeBook()
    model().open(book)
    assertEquals(grounded.id,model().ui.value.narrationId)
   }
  }finally{
   compose.runOnUiThread{
    model().closeBook()
    prefs.edit().putString(preferenceKey,savedNarrator).apply()
    model().settings(originalSettings)
   }
  }
 }

}

@RunWith(AndroidJUnit4::class)
class NarratorStartupTest {
 @get:Rule val compose=createEmptyComposeRule()

 @Test fun startupOffersEightVoicesAndRemembersTheConfirmedChoice(){
  val prefs=InstrumentationRegistry.getInstrumentation().targetContext.getSharedPreferences("reader",0)
  val language=prefs.getString("language",null)
  val key="narration:narrivoy-fixture:en"
  val previous=prefs.getString(key,null)
  prefs.edit().putString("language","en").putString(key,"default").commit()
  try{
   ActivityScenario.launch(MainActivity::class.java).use{scenario->
    compose.waitUntil(120000){compose.onAllNodesWithTag("narrator-setup").fetchSemanticsNodes().isNotEmpty()}
    scenario.onActivity{activity->
     val model=ViewModelProvider(activity)[ReaderModel::class.java]
     val edition=model.ui.value.voiceSetupBook!!.book.editions.getValue("en")
     assertEquals(8,edition.voices.size)
     assertFalse(edition.hasVoice("default"))
     assertFalse(model.player.playWhenReady)
    }
    compose.onNodeWithTag("confirm-narrator").assertIsNotEnabled()
    compose.onNodeWithTag("preview-voice-clear-guide").performClick()
    compose.onNodeWithTag("confirm-narrator").assertIsNotEnabled()
    compose.onNodeWithTag("setup-voice-clear-guide").performClick()
    compose.onNodeWithTag("confirm-narrator").performClick()
    compose.onNodeWithTag("narrator-setup").assertDoesNotExist()
    assertEquals("clear-guide",prefs.getString(key,null))
   }
   ActivityScenario.launch(MainActivity::class.java).use{
    compose.onNodeWithTag("narrator-setup").assertDoesNotExist()
    compose.onNodeWithTag("open-bookshop").assertIsDisplayed()
   }
  }finally{
   prefs.edit().putString("language",language).putString(key,previous).commit()
  }
 }
}
