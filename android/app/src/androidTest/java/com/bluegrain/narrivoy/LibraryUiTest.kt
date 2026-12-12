package com.bluegrain.narrivoy

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStore
import androidx.test.ext.junit.runners.AndroidJUnit4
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
  compose.waitUntil(30000){model().ui.value.installed.isNotEmpty()}
  return model().ui.value.installed.first()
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

 @Test fun klaraIsTheOnlyRussianNarratorAndPickerIsHidden(){
  val book=installed();val originalSettings=model().ui.value.settings
  val base=book.book.editions.getValue("ru")
  assertEquals("Клара",base.narrator);assertTrue(base.narrations.isEmpty())
  compose.runOnUiThread{
   model().closeBook()
   compose.activity.getSharedPreferences("reader",0).edit().putString("narration:${book.book.id}:ru","ru-grigory-lively").commit()
   model().reload();model().settings(originalSettings.copy(language="ru",narration=true));model().open(book)
   assertEquals("default",model().ui.value.narrationId)
   assertEquals(base,model().ui.value.edition)
   assertTrue(model().player.currentMediaItem!!.localConfiguration!!.uri.path!!.endsWith(base.audio))
  }
  compose.onNodeWithTag("settings-gesture").performTouchInput{val start=Offset(width/2f,height-140f);swipe(start,start+Offset(0f,-300f),450)}
  compose.onNodeWithTag("narration-panel").assertIsDisplayed()
  compose.onNodeWithTag("narrator-picker").assertDoesNotExist()
  compose.onNodeWithText(compose.activity.getString(R.string.done)).performClick()
  compose.onNodeWithTag("narration-transport").assertIsDisplayed()
  compose.runOnUiThread{model().closeBook();model().settings(originalSettings)}
 }

}
