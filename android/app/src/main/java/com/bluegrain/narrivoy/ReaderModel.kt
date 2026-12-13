package com.bluegrain.narrivoy

import android.app.Application
import android.net.Uri
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import androidx.media3.common.MediaItem
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

data class ReaderSettings(val uiLanguage:String="en",val language:String="en",val explanation:String="ru",val speed:Float=1f,val narration:Boolean=true,val autoScroll:Boolean=true,val reducedMotion:Boolean=false)
data class ReaderUi(val installed:List<InstalledBook> = emptyList(),val opened:InstalledBook?=null,val settings:ReaderSettings=ReaderSettings(),val position:Long=0,val playing:Boolean=false,val edition:Edition?=null,val narrationId:String="default",val visiblePassage:String?=null,val lookup:Word?=null,val busy:Boolean=false,val message:String?=null,val voiceSetupBook:InstalledBook?=null)
class ReaderModel(app:Application):AndroidViewModel(app){
 private val prefs=app.getSharedPreferences("reader",0)
 val store=BookStore(app)
 val player=ExoPlayer.Builder(app).build().apply{setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_SPEECH).build(),true);setHandleAudioBecomingNoisy(true)}
 private val mutable=MutableStateFlow(ReaderUi(installed=libraryBooks(),settings=ReaderSettings(uiLanguage=prefs.getString("uiLanguage","en")!!,language=prefs.getString("language","en")!!,explanation=prefs.getString("explanation","ru")!!,speed=prefs.getFloat("speed",1f),narration=prefs.getBoolean("narration",true),autoScroll=prefs.getBoolean("autoScroll",true),reducedMotion=prefs.getBoolean("reducedMotion",false))))
 val ui=mutable.asStateFlow();private var resumeAfterLookup=false;private var tick=0
 private var membershipExpiryJob:Job?=null
 private var startupVoiceChecked=false
 init{
  migrateProgress(mutable.value.installed)
  checkStartupVoice()
  scheduleMembershipExpiry()
  viewModelScope.launch{while(isActive){delay(40);if(mutable.value.opened!=null){val position=player.currentPosition.coerceAtLeast(0);mutable.value=mutable.value.copy(position=position,playing=player.isPlaying);if(++tick%25==0)saveProgress()}}}
  if(BuildConfig.DEMO&&mutable.value.installed.none{it.directory.name.endsWith("-${BuildConfig.BUNDLED_BOOK_HASH.take(12)}")}){
   viewModelScope.launch{
    try{
     withContext(Dispatchers.IO){
      for(name in app.assets.list("bookpacks")?:emptyArray()){
       val f=java.io.File(app.cacheDir,name)
       try{
        app.assets.open("bookpacks/$name").use{input->f.outputStream().use{input.copyTo(it)}}
        store.install(f,BuildConfig.BUNDLED_BOOK_HASH)
       }finally{f.delete()}
      }
     }
     reload()
    }catch(e:CancellationException){throw e}catch(e:Exception){message("Book installation failed: ${e.message}")}
   }
  }
 }
 private fun progressKey()=mutable.value.opened?.let{"${it.book.id}:${mutable.value.settings.language}"}
 private fun voiceKey(book:InstalledBook,language:String)="narration:${book.book.id}:$language"
 private fun savedVoice(book:InstalledBook,edition:Edition):String? =
  prefs.getString(voiceKey(book,edition.language),"default")?.takeIf(edition::hasVoice)
 private fun checkStartupVoice(){
  val state=mutable.value
  if(startupVoiceChecked||state.opened!=null)return
  val language=state.settings.language
  val book=state.installed.firstOrNull{it.book.editions[language]?.narratorId!=null}?:return
  startupVoiceChecked=true
  if(savedVoice(book,book.book.editions.getValue(language))==null)mutable.value=state.copy(voiceSetupBook=book)
 }
 fun saveProgress(){
  val key=progressKey()?:return
  val state=mutable.value
  val book=state.opened?:return
  val position=player.currentPosition.coerceAtLeast(0)
  val completed=state.settings.narration&&(player.playbackState==Player.STATE_ENDED||position>=state.edition!!.duration)
  prefs.edit().putInt("progressVersion:${book.book.id}",book.book.version).putLong("position:$key",position).putString("passage:$key",state.visiblePassage).putBoolean("reading:${book.book.id}",!completed).apply()
 }
 private fun libraryBooks():List<InstalledBook>{
  val owned=ownedIds()+memberIds()
  return orderLibrary(store.installed().filter{BuildConfig.DEMO||it.book.id in owned}){book->
   val started=book.book.editions.keys.any{prefs.contains("position:${book.book.id}:$it")||prefs.contains("passage:${book.book.id}:$it")}
   LibraryProgress(prefs.getBoolean("reading:${book.book.id}",started),prefs.getLong("lastOpened:${book.book.id}",0))
  }
 }
 private fun migrateProgress(books:List<InstalledBook>){
  for(latest in books){
   val id=latest.book.id
   val version=prefs.getInt("progressVersion:$id",latest.book.version)
   val edit=prefs.edit()
   if(version!=latest.book.version){
    store.revision(id,version)?.let{previous->
     for((language,edition)in latest.book.editions){
      val key="position:$id:$language"
      val narrationId=prefs.getString("narration:$id:$language","default")!!
      val before=previous.book.editions[language]?.narration(narrationId)
      if(before!=null&&prefs.contains(key))edit.putLong(key,remapNarrationPosition(before,edition.narration(narrationId),prefs.getLong(key,0)))
     }
    }
   }
   for((language,edition)in latest.book.editions){
    val key=voiceKey(latest,language)
    if(savedVoice(latest,edition)==null){
     if(edition.narratorId==null)edit.putString(key,"default") else edit.remove(key)
    }
   }
   edit.putInt("progressVersion:$id",latest.book.version).apply()
  }
 }
 fun reload(){
  val books=libraryBooks()
  val opened=mutable.value.opened
  val replacement=opened?.let{old->books.find{it.book.id==old.book.id&&it.directory!=old.directory}}
  if(replacement!=null){saveProgress();player.pause();resumeAfterLookup=false}
  migrateProgress(books)
  mutable.value=mutable.value.copy(installed=books)
  if(replacement!=null){mutable.value=mutable.value.copy(opened=replacement,lookup=null,playing=false);loadEdition()}
  checkStartupVoice()
 }
 fun open(book:InstalledBook){saveProgress();player.pause();prefs.edit().putBoolean("reading:${book.book.id}",true).putLong("lastOpened:${book.book.id}",System.currentTimeMillis()).apply();mutable.value=mutable.value.copy(opened=book,lookup=null,playing=false);loadEdition()}

 private fun loadEdition(){
  val state=mutable.value
  val opened=state.opened?:return
  val base=opened.book.editions[state.settings.language]
  if(base==null){
   player.clearMediaItems()
   mutable.value=state.copy(opened=null,edition=null,narrationId="default",lookup=null,playing=false,position=0,visiblePassage=null,voiceSetupBook=null)
   return
  }
  val selected=savedVoice(opened,base)
  val edition=base.narration(selected?:"default")
  player.setMediaItem(MediaItem.fromUri(Uri.fromFile(store.asset(opened,edition.audio))))
  player.prepare()
  player.setPlaybackSpeed(state.settings.speed)
  val key="${opened.book.id}:${base.language}"
  val position=prefs.getLong("position:$key",0).coerceIn(0,edition.duration)
  player.seekTo(position)
  mutable.value=state.copy(position=position,playing=false,edition=edition,narrationId=selected?:"default",
   visiblePassage=prefs.getString("passage:$key",null),lookup=null,voiceSetupBook=opened.takeIf{selected==null})
 }
 fun selectNarration(book:InstalledBook,id:String){
  val state=mutable.value
  val base=book.book.editions[state.settings.language]?:return
  val previous=savedVoice(book,base)
  if(!base.hasVoice(id)||id==previous)return
  val isOpen=state.opened==book
  val positionKey="position:${book.book.id}:${base.language}"
  val shouldResume=isOpen&&state.settings.narration&&player.playWhenReady&&player.playbackState!=Player.STATE_ENDED
  if(isOpen){saveProgress();player.pause();resumeAfterLookup=false}
  val edit=prefs.edit().putString(voiceKey(book,base.language),id)
  if(prefs.contains(positionKey)){
   val position=remapNarrationPosition(base.narration(previous?:"default"),base.narration(id),prefs.getLong(positionKey,0))
   edit.putLong(positionKey,position)
  }
  edit.apply()
  mutable.value=mutable.value.copy(voiceSetupBook=null)
  if(isOpen){
   loadEdition()
   if(shouldResume)player.play()
  }
 }
 fun settings(settings:ReaderSettings){val old=mutable.value.settings;val keepPlaying=player.isPlaying&&old.language==settings.language&&old.uiLanguage==settings.uiLanguage&&settings.narration;saveProgress();if(!keepPlaying)player.pause();resumeAfterLookup=false;mutable.value=mutable.value.copy(settings=settings,lookup=null,playing=keepPlaying);prefs.edit().putString("uiLanguage",settings.uiLanguage).putString("language",settings.language).putString("explanation",settings.explanation).putFloat("speed",settings.speed).putBoolean("narration",settings.narration).putBoolean("autoScroll",settings.autoScroll).putBoolean("reducedMotion",settings.reducedMotion).apply();if(old.language!=settings.language)loadEdition();else player.setPlaybackSpeed(settings.speed)}
 fun playPause(){if(!mutable.value.settings.narration||mutable.value.lookup!=null||mutable.value.voiceSetupBook!=null)return;if(player.isPlaying)player.pause() else {val e=mutable.value.edition?:return;if(player.currentPosition>=e.duration)player.seekTo(0);mutable.value=mutable.value.copy(visiblePassage=null);player.play()}}
 fun seek(time:Long){val e=mutable.value.edition?:return;player.seekTo(time.coerceIn(0,e.duration));mutable.value=mutable.value.copy(position=time.coerceIn(0,e.duration),visiblePassage=null);saveProgress()}
 fun visible(id:String){if(!mutable.value.settings.narration){mutable.value=mutable.value.copy(visiblePassage=id);saveProgress()}}
 fun lookup(word:Word){if(mutable.value.lookup==null)resumeAfterLookup=player.isPlaying;player.pause();mutable.value=mutable.value.copy(lookup=word,playing=false)}
 fun closeLookup(){val word=mutable.value.lookup?:return;val resume=resumeAfterLookup&&mutable.value.settings.narration;resumeAfterLookup=false;mutable.value=mutable.value.copy(lookup=null);if(resume){seek((word.start-2000).coerceAtLeast(0));player.play()}}
 fun closeBook(){saveProgress();player.pause();resumeAfterLookup=false;mutable.value=mutable.value.copy(opened=null,edition=null,narrationId="default",lookup=null,playing=false,installed=libraryBooks(),voiceSetupBook=null)}
 fun background(){saveProgress();player.pause();resumeAfterLookup=false;mutable.value=mutable.value.copy(playing=false)}
 fun message(text:String?){mutable.value=mutable.value.copy(message=text)}
 fun busy(value:Boolean){mutable.value=mutable.value.copy(busy=value)}
 fun account(accountId:String){
  if(prefs.getString("account",null)==accountId)return
  prefs.edit().putString("account",accountId).remove("ownership").remove("memberBookIds").remove("memberUntil").apply()
  closeBook()
  scheduleMembershipExpiry()
 }
 fun clearAccount(){
  player.stop()
  player.clearMediaItems()
  resumeAfterLookup=false
  membershipExpiryJob?.cancel()
  val accountKeys=setOf("account","ownership","memberBookIds","memberUntil")
  val progressPrefixes=listOf("progressVersion:","position:","passage:","reading:","lastOpened:")
  val edit=prefs.edit()
  prefs.all.keys.filter{key->key in accountKeys || progressPrefixes.any{key.startsWith(it)}}.forEach{edit.remove(it)}
  edit.apply()
  mutable.value=mutable.value.copy(opened=null,lookup=null,playing=false,position=0,visiblePassage=null,installed=libraryBooks(),voiceSetupBook=null)
 }
 fun ownedIds():Set<String> = prefs.getStringSet("ownership",emptySet())!!.toSet()
 fun memberIds():Set<String> = if(prefs.getLong("memberUntil",0)>System.currentTimeMillis())prefs.getStringSet("memberBookIds",emptySet())!!.toSet() else emptySet()
 fun hasAccount()=prefs.contains("account")
 fun ownership(ids:Set<String>){
  prefs.edit().putStringSet("ownership",ids).apply()
  refreshAccess()
 }
 fun membership(wallet:WalletStatus){
  prefs.edit().putLong("memberUntil",wallet.memberUntil).putStringSet("memberBookIds",wallet.memberBookIds).apply()
  scheduleMembershipExpiry()
  refreshAccess()
 }
 private fun scheduleMembershipExpiry(){
  membershipExpiryJob?.cancel()
  val until=prefs.getLong("memberUntil",0)
  if(until>System.currentTimeMillis())membershipExpiryJob=viewModelScope.launch{
   while(System.currentTimeMillis()<until)delay((until-System.currentTimeMillis()).coerceIn(1L,60_000L))
   refreshAccess()
  }
 }
 private fun refreshAccess(){
  val available=ownedIds()+memberIds()
  if(!BuildConfig.DEMO&&mutable.value.opened?.book?.id?.let{it !in available}==true)closeBook()
  reload()
 }
 override fun onCleared(){saveProgress();player.release();super.onCleared()}
}
