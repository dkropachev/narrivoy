package com.bluegrain.narrivoy

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.*
import androidx.compose.ui.unit.dp
import androidx.compose.ui.text.style.TextOverflow

@Composable fun NarrationTransport(model:ReaderModel,state:ReaderUi){
 val edition=state.edition?:return
 var dragging by remember(edition.language){mutableStateOf<Float?>(null)}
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
 val base=state.opened?.book?.editions?.get(state.settings.language)?:return
 if(base.narrations.isEmpty())return
 var expanded by remember{mutableStateOf(false)}
 val original=base.narrator?:stringResource(R.string.original_narration)
 val selected=base.narrations.find{it.id==state.narrationId}?.title?:original
 Box(Modifier.fillMaxWidth()){
  TextButton(onClick={expanded=true},modifier=Modifier.fillMaxWidth().heightIn(min=48.dp).testTag("narrator-picker"),contentPadding=PaddingValues(horizontal=0.dp)){
   Text(stringResource(R.string.narration),color=Ink,modifier=Modifier.padding(end=16.dp),style=MaterialTheme.typography.bodyMedium)
   Text(selected,modifier=Modifier.weight(1f),maxLines=1,overflow=TextOverflow.Ellipsis,style=MaterialTheme.typography.labelLarge)
   Canvas(Modifier.padding(start=8.dp).size(16.dp)){
    drawLine(Sea,Offset(size.width*.2f,size.height*.4f),Offset(size.width*.5f,size.height*.7f),2.dp.toPx(),StrokeCap.Round)
    drawLine(Sea,Offset(size.width*.5f,size.height*.7f),Offset(size.width*.8f,size.height*.4f),2.dp.toPx(),StrokeCap.Round)
   }
  }
  DropdownMenu(expanded=expanded,onDismissRequest={expanded=false},containerColor=Paper){
   DropdownMenuItem(text={Text(original)},leadingIcon={RadioButton(state.narrationId=="default",onClick=null)},onClick={model.selectNarration("default");expanded=false},modifier=Modifier.testTag("narrator-default").semantics{this.selected=state.narrationId=="default"})
   for(n in base.narrations)DropdownMenuItem(text={Column{Text(n.title);if(n.description.isNotBlank())Text(n.description,style=MaterialTheme.typography.bodySmall)}},leadingIcon={RadioButton(state.narrationId==n.id,onClick=null)},onClick={model.selectNarration(n.id);expanded=false},modifier=Modifier.testTag("narrator-${n.id}").semantics{this.selected=state.narrationId==n.id})
  }
 }
}
