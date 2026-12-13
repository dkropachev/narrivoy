package com.bluegrain.narrivoy

import android.net.Uri
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.dp
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer

@Composable fun NarrationTransport(model:ReaderModel,state:ReaderUi){
 val edition=state.edition?:return
 var dragging by remember(edition.language,state.narrationId){mutableStateOf<Float?>(null)}
 var speedMenu by remember{mutableStateOf(false)}
 val positionLabel=stringResource(R.string.position)
 val speedLabel=stringResource(R.string.narration_speed)
 Column(Modifier.fillMaxWidth().testTag("narration-transport")){
  Canvas(Modifier.align(Alignment.CenterHorizontally).padding(top=4.dp).size(32.dp,3.dp)){
   drawLine(Sea.copy(alpha=.35f),Offset(0f,size.height/2),Offset(size.width,size.height/2),size.height,StrokeCap.Round)
  }
  Row(Modifier.fillMaxWidth().padding(horizontal=12.dp),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(8.dp)){
   FilledTonalButton(onClick={
    if(!state.settings.narration)model.settings(state.settings.copy(narration=true))
    model.playPause()
   },contentPadding=PaddingValues(horizontal=12.dp),modifier=Modifier.height(48.dp)){
    Text(stringResource(if(state.playing)R.string.pause else R.string.play),style=MaterialTheme.typography.labelLarge,maxLines=1)
   }
   Slider(value=dragging?:state.position.toFloat(),valueRange=0f..edition.duration.toFloat(),onValueChange={dragging=it},onValueChangeFinished={dragging?.let{model.seek(it.toLong())};dragging=null},modifier=Modifier.weight(1f).height(48.dp).semantics{contentDescription=positionLabel})
   Box{
    TextButton(onClick={speedMenu=true},contentPadding=PaddingValues(horizontal=8.dp),modifier=Modifier.sizeIn(minWidth=48.dp,minHeight=48.dp).semantics{contentDescription=speedLabel}){
     Text("${state.settings.speed.toString().removeSuffix(".0")}×",style=MaterialTheme.typography.labelLarge)
    }
    DropdownMenu(expanded=speedMenu,onDismissRequest={speedMenu=false},containerColor=Paper){
     for(speed in listOf(.75f,1f,1.25f,1.5f))DropdownMenuItem(text={Text("$speed×")},onClick={model.settings(state.settings.copy(speed=speed));speedMenu=false})
    }
   }
  }
 }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable fun NarrationPanel(model:ReaderModel,state:ReaderUi,onDismiss:()->Unit){
 ModalBottomSheet(onDismissRequest=onDismiss,containerColor=Paper,sheetState=rememberModalBottomSheetState(skipPartiallyExpanded=true),modifier=Modifier.testTag("narration-panel"),dragHandle={BottomSheetDefaults.DragHandle(modifier=Modifier.padding(vertical=6.dp))}){
  Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal=20.dp).padding(bottom=16.dp),verticalArrangement=Arrangement.spacedBy(4.dp)){
   Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){
    Text(stringResource(R.string.narration),Modifier.weight(1f),style=MaterialTheme.typography.titleLarge)
    TextButton(onClick=onDismiss){Text(stringResource(R.string.done))}
   }
   if(state.opened==null)Text(stringResource(R.string.open_book_first),style=MaterialTheme.typography.bodyMedium)
   else{
    NarrationPicker(model,state)
    SettingSwitch(stringResource(R.string.narration_enabled),state.settings.narration){model.settings(state.settings.copy(narration=it))}
    SettingSwitch(stringResource(R.string.follow_words),state.settings.autoScroll){model.settings(state.settings.copy(autoScroll=it))}
   }
  }
 }
}

@Composable private fun NarrationPicker(model:ReaderModel,state:ReaderUi){
 val book=state.opened?:return
 val base=book.book.editions[state.settings.language]?:return
 if(base.narrations.isEmpty())return
 var expanded by remember{mutableStateOf(false)}
 val original=base.narrator?:stringResource(R.string.original_narration)
 val selected=base.voices.find{it.id==state.narrationId}?.title?:original
 Box(Modifier.fillMaxWidth()){
  TextButton(onClick={expanded=true},modifier=Modifier.fillMaxWidth().heightIn(min=48.dp).testTag("narrator-picker"),contentPadding=PaddingValues(horizontal=0.dp)){
   Text(stringResource(R.string.narrator_voice),color=Ink,modifier=Modifier.padding(end=16.dp),style=MaterialTheme.typography.bodyMedium)
   Text(selected,modifier=Modifier.weight(1f),maxLines=1,overflow=TextOverflow.Ellipsis,style=MaterialTheme.typography.labelLarge)
   Canvas(Modifier.padding(start=8.dp).size(16.dp)){
    drawLine(Sea,Offset(size.width*.2f,size.height*.4f),Offset(size.width*.5f,size.height*.7f),2.dp.toPx(),StrokeCap.Round)
    drawLine(Sea,Offset(size.width*.5f,size.height*.7f),Offset(size.width*.8f,size.height*.4f),2.dp.toPx(),StrokeCap.Round)
   }
  }
  DropdownMenu(expanded=expanded,onDismissRequest={expanded=false},containerColor=Paper){
   for(voice in base.voices)DropdownMenuItem(
    text={Column{Text(voice.title?:original);if(voice.description.isNotBlank())Text(voice.description,style=MaterialTheme.typography.bodySmall)}},
    leadingIcon={RadioButton(state.narrationId==voice.id,onClick=null)},
    onClick={model.selectNarration(book,voice.id);expanded=false},
    modifier=Modifier.testTag("narrator-${voice.id}").semantics{this.selected=state.narrationId==voice.id}
   )
  }
 }
}

@Composable fun NarratorSetup(book:InstalledBook,edition:Edition,model:ReaderModel,onBack:()->Unit){
 val context=LocalContext.current
 val voices=remember(edition){edition.voices}
 var selection by rememberSaveable(book.book.id,edition.language){mutableStateOf<String?>(null)}
 var preview by remember(book.directory,edition.language){mutableStateOf<String?>(null)}
 var previewFailed by remember(book.directory,edition.language){mutableStateOf(false)}
 val player=remember(book.directory,edition.language){
  ExoPlayer.Builder(context.applicationContext).build().apply{
   setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_SPEECH).build(),true)
   setHandleAudioBecomingNoisy(true)
  }
 }
 fun stopPreview(){player.stop();preview=null}
 LifecycleEventEffect(Lifecycle.Event.ON_STOP){stopPreview()}
 DisposableEffect(player){
  val listener=object:Player.Listener{
   override fun onPlaybackStateChanged(playbackState:Int){
    if(playbackState==Player.STATE_ENDED)preview=null
   }
   override fun onPlayerError(error:androidx.media3.common.PlaybackException){
    preview=null
    previewFailed=true
   }
  }
  player.addListener(listener)
  onDispose{player.removeListener(listener);player.release()}
 }
 Dialog(onDismissRequest=onBack,properties=DialogProperties(dismissOnClickOutside=false)){
  Surface(
   modifier=Modifier.fillMaxWidth().fillMaxHeight(.85f).testTag("narrator-setup"),
   shape=MaterialTheme.shapes.extraLarge,color=Paper,contentColor=Ink
  ){
   Column(Modifier.padding(vertical=20.dp)){
    Column(Modifier.padding(horizontal=20.dp),verticalArrangement=Arrangement.spacedBy(6.dp)){
     Text(stringResource(R.string.choose_narrator),style=MaterialTheme.typography.headlineSmall)
     Text("${edition.title} · ${languageName(edition.language)}",style=MaterialTheme.typography.bodyMedium,color=Sea)
    }
    LazyColumn(
     modifier=Modifier.weight(1f).fillMaxWidth().selectableGroup().testTag("narrator-setup-voices"),
     contentPadding=PaddingValues(vertical=12.dp),
    ){
     items(voices,key={it.id}){voice->
      val name=voice.title?:stringResource(R.string.original_narration)
      val playing=preview==voice.id
      val previewLabel=stringResource(if(playing)R.string.stop_voice_preview else R.string.play_voice_preview,name)
      Row(Modifier.fillMaxWidth().padding(end=12.dp),verticalAlignment=Alignment.CenterVertically){
       Row(
        Modifier.weight(1f).heightIn(min=56.dp).selectable(
         selected=selection==voice.id,onClick={selection=voice.id},role=Role.RadioButton
        ).testTag("setup-voice-${voice.id}").padding(start=14.dp,end=8.dp,top=10.dp,bottom=10.dp),
        verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.spacedBy(10.dp)
       ){
        RadioButton(selected=selection==voice.id,onClick=null)
        Column(verticalArrangement=Arrangement.spacedBy(2.dp)){
         Text(name,style=MaterialTheme.typography.titleSmall)
         if(voice.description.isNotBlank())Text(voice.description,style=MaterialTheme.typography.bodySmall)
        }
       }
       TextButton(
        modifier=Modifier.heightIn(min=48.dp).testTag("preview-voice-${voice.id}").semantics{contentDescription=previewLabel},
        onClick={
         stopPreview()
         previewFailed=false
         if(!playing){
          val uri=Uri.fromFile(model.store.asset(book,voice.audio))
          player.setMediaItem(MediaItem.Builder().setUri(uri).setClippingConfiguration(
           MediaItem.ClippingConfiguration.Builder().setEndPositionMs(8000).build()
          ).build())
          preview=voice.id
          player.prepare()
          player.play()
         }
        }
       ){Text(stringResource(if(playing)R.string.stop_preview else R.string.play))}
      }
      HorizontalDivider(Modifier.padding(horizontal=20.dp))
     }
    }
    if(previewFailed)Text(stringResource(R.string.voice_preview_failed),
     Modifier.padding(horizontal=20.dp,vertical=6.dp).semantics{liveRegion=LiveRegionMode.Polite},
     style=MaterialTheme.typography.bodySmall,color=MaterialTheme.colorScheme.error)
    Button(
     onClick={selection?.let{stopPreview();model.selectNarration(book,it)}},
     enabled=selection!=null,
     modifier=Modifier.fillMaxWidth().padding(horizontal=20.dp).heightIn(min=48.dp).testTag("confirm-narrator")
    ){Text(stringResource(R.string.use_voice))}
   }
  }
 }
}
