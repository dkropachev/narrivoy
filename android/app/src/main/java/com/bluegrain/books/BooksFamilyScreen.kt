package com.bluegrain.books

import android.graphics.BitmapFactory
import androidx.activity.ComponentActivity
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import java.io.File

@Composable fun BooksFamilyScreen(model:ReaderModel,api:BooksApi,billing:BillingGateway,accountId:String?,freeRemaining:Int,onSignIn:()->Unit,onClose:()->Unit){
 val state by model.ui.collectAsStateWithLifecycle()
 val context=LocalContext.current
 val scope=rememberCoroutineScope()
 var tab by rememberSaveable{mutableIntStateOf(0)}
 var busy by remember{mutableStateOf(false)}
 var error by remember{mutableStateOf<String?>(null)}
 var catalog by remember{mutableStateOf<List<CatalogBook>>(emptyList())}
 var owned by remember{mutableStateOf(model.ownedIds())}
 var remaining by remember{mutableIntStateOf(freeRemaining)}
 var family by remember(accountId){mutableStateOf<FamilySummary?>(null)}
 var familyLoaded by remember(accountId){mutableStateOf(accountId==null)}
 var invite by remember{mutableStateOf<FamilyInvite?>(null)}
 var refresh by remember{mutableIntStateOf(0)}
 val online=BuildConfig.BACKEND_URL.isNotBlank()&&BuildConfig.GOOGLE_WEB_CLIENT_ID.isNotBlank()
 fun task(block:suspend()->Unit){scope.launch{busy=true;error=null;try{block()}catch(e:CancellationException){throw e}catch(e:Exception){error=e.message?:context.getString(R.string.operation_failed)}finally{busy=false}}}
 suspend fun syncOwnership(){owned=api.ownership();model.ownership(owned);remaining=api.request("/me").getInt("freeRemaining")}
 LaunchedEffect(state.settings.language,accountId,refresh){
  if(!online)return@LaunchedEffect
  busy=true;error=null
  try{
   catalog=api.catalog(state.settings.language)
   if(accountId!=null){familyLoaded=false;family=api.family();familyLoaded=true;syncOwnership()}
  }catch(e:CancellationException){throw e}catch(e:Exception){error=e.message?:context.getString(R.string.operation_failed)}finally{busy=false}
 }
 Surface(color=Paper,modifier=Modifier.fillMaxSize().testTag("books-family-screen")){
  Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing)){
   Row(Modifier.fillMaxWidth().padding(horizontal=12.dp,vertical=4.dp),verticalAlignment=Alignment.CenterVertically){
    TextButton(onClick=onClose){Text(stringResource(R.string.back_reading))}
    Spacer(Modifier.weight(1f))
    if(online)TextButton(onClick={refresh++},enabled=!busy){Text(stringResource(R.string.refresh))}
   }
   Text(stringResource(R.string.books_family),Modifier.padding(horizontal=24.dp,vertical=12.dp),style=MaterialTheme.typography.headlineLarge,fontFamily=FontFamily.Serif)
   val titles=listOf(R.string.shop,R.string.family,R.string.preferences)
   PrimaryTabRow(selectedTabIndex=tab,containerColor=Paper){titles.forEachIndexed{index,title->Tab(selected=tab==index,onClick={tab=index},text={Text(stringResource(title))})}}
   if(busy)LinearProgressIndicator(Modifier.fillMaxWidth())
   error?.let{Text(it,Modifier.padding(24.dp),color=MaterialTheme.colorScheme.error)}
   if(tab!=2){
    if(!online)Text(stringResource(R.string.account_offline),Modifier.padding(horizontal=24.dp,vertical=16.dp),style=MaterialTheme.typography.bodyMedium,color=Sea)
    else Row(Modifier.fillMaxWidth().padding(horizontal=24.dp,vertical=8.dp),verticalAlignment=Alignment.CenterVertically){
     if(accountId==null)Button(onClick=onSignIn,enabled=!busy&&!state.busy){Text(stringResource(R.string.sign_in))}
     else{Text(stringResource(R.string.signed_in),Modifier.weight(1f),style=MaterialTheme.typography.labelLarge);TextButton(onClick={task{billing.restore();syncOwnership()}},enabled=!busy){Text(stringResource(R.string.restore))}}
    }
   }
   when(tab){
    0->LazyColumn(Modifier.weight(1f).fillMaxWidth(),contentPadding=PaddingValues(24.dp),verticalArrangement=Arrangement.spacedBy(24.dp)){
     if(online&&accountId!=null)item{Text(stringResource(R.string.free_choices,remaining),color=Sea)}
     items(state.installed.filter{it.book.editions.containsKey(state.settings.language)},key={"installed-${it.book.id}"}){book->
      Row(horizontalArrangement=Arrangement.spacedBy(16.dp),verticalAlignment=Alignment.CenterVertically){
       val image=remember(book.directory){BitmapFactory.decodeFile(File(book.directory,book.book.cover).path)?.asImageBitmap()}
       image?.let{Image(it,null,Modifier.width(76.dp).height(104.dp),contentScale=ContentScale.Crop)}
       Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(8.dp)){Text(book.book.editions.getValue(state.settings.language).title,style=MaterialTheme.typography.titleLarge,fontFamily=FontFamily.Serif);Text(book.book.author,style=MaterialTheme.typography.bodyMedium);Text(stringResource(R.string.in_library),color=Sea,style=MaterialTheme.typography.labelLarge)}
      }
     }
     items(catalog.filter{c->state.installed.none{it.book.id==c.id}},key={it.id}){book->
      Column(verticalArrangement=Arrangement.spacedBy(8.dp)){
       Text(book.title,style=MaterialTheme.typography.titleLarge,fontFamily=FontFamily.Serif)
       Text(book.author,style=MaterialTheme.typography.bodyMedium,color=Sea)
       Row(horizontalArrangement=Arrangement.spacedBy(8.dp)){
        if(book.id in owned||remaining>0)Button(enabled=accountId!=null&&!busy,onClick={task{if(book.id !in owned)api.claim(book.id);syncOwnership();api.download(book,model.store);model.reload()}}){Text(stringResource(if(book.id in owned)R.string.download else R.string.choose_free))}
        if(book.id !in owned)OutlinedButton(enabled=accountId!=null&&!busy,onClick={task{billing.buy(book,accountId!!)}}){Text(stringResource(R.string.buy))}
       }
      }
     }
     if(catalog.isEmpty())item{Text(stringResource(if(online)R.string.shop_empty else R.string.shop_offline),style=MaterialTheme.typography.bodyMedium,color=Sea)}
    }
    1->FamilyPage(family,invite,enabled=online&&accountId!=null&&familyLoaded&&!busy,
     onCreate={name,member->task{family=api.createFamily(name,member);invite=null;syncOwnership()}},
     onJoin={code,member->task{family=api.joinFamily(code,member);invite=null;syncOwnership()}},
     onInvite={task{invite=api.invite()}},
     onLeave={task{api.leaveFamily();family=null;invite=null;syncOwnership()}})
    2->Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(24.dp),verticalArrangement=Arrangement.spacedBy(20.dp)){
     Text(stringResource(R.string.ui_language),style=MaterialTheme.typography.titleMedium)
     LanguagePicker(state.settings.uiLanguage,"ui-language"){lang->
      if(lang!=state.settings.uiLanguage){model.settings(state.settings.copy(uiLanguage=lang));(context as ComponentActivity).recreate()}
     }
     Text(stringResource(R.string.language_help),style=MaterialTheme.typography.bodyMedium,color=Sea)
     HorizontalDivider()
     Text(stringResource(R.string.reading_language),style=MaterialTheme.typography.titleMedium)
     LanguagePicker(state.settings.language,"reading-language"){model.settings(state.settings.copy(language=it))}
     Text(stringResource(R.string.explanation_language),style=MaterialTheme.typography.titleMedium)
     LanguagePicker(state.settings.explanation,"explanation-language"){model.settings(state.settings.copy(explanation=it))}
     SettingSwitch(stringResource(R.string.reduced_motion),state.settings.reducedMotion){model.settings(state.settings.copy(reducedMotion=it))}
    }
   }
  }
 }
}

@Composable private fun FamilyPage(family:FamilySummary?,invite:FamilyInvite?,enabled:Boolean,onCreate:(String,String)->Unit,onJoin:(String,String)->Unit,onInvite:()->Unit,onLeave:()->Unit){
 var name by rememberSaveable{mutableStateOf("")}
 var member by rememberSaveable{mutableStateOf("")}
 var code by rememberSaveable{mutableStateOf("")}
 var confirmLeave by remember{mutableStateOf(false)}
 var copied by remember(invite){mutableStateOf(false)}
 val clipboard=LocalClipboardManager.current
 Column(Modifier.fillMaxSize().imePadding().verticalScroll(rememberScrollState()).padding(24.dp),verticalArrangement=Arrangement.spacedBy(20.dp)){
  Text(family?.name?:stringResource(R.string.shared_family),style=MaterialTheme.typography.headlineSmall,fontFamily=FontFamily.Serif)
  Text(stringResource(R.string.family_help),style=MaterialTheme.typography.bodyLarge,color=Sea)
  if(family==null){
   OutlinedTextField(member,{member=it},Modifier.fillMaxWidth(),label={Text(stringResource(R.string.your_name))},singleLine=true)
   OutlinedTextField(name,{name=it},Modifier.fillMaxWidth(),label={Text(stringResource(R.string.family_name))},singleLine=true)
   Button(onClick={onCreate(name.trim(),member.trim())},enabled=enabled&&name.trim().length in 1..60&&member.trim().length in 1..80){Text(stringResource(R.string.create_family))}
   HorizontalDivider()
   OutlinedTextField(code,{code=it},Modifier.fillMaxWidth(),label={Text(stringResource(R.string.invitation_code))},singleLine=true)
   OutlinedButton(onClick={onJoin(code.trim(),member.trim())},enabled=enabled&&code.trim().matches(Regex("[A-Za-z0-9_-]{24}"))&&member.trim().length in 1..80){Text(stringResource(R.string.join_family))}
  }else{
   Text(stringResource(R.string.family_members,family.members.size),style=MaterialTheme.typography.titleMedium)
   for(person in family.members)Row(Modifier.fillMaxWidth(),verticalAlignment=Alignment.CenterVertically){Text(person.name,Modifier.weight(1f),style=MaterialTheme.typography.bodyLarge);Text(listOfNotNull(if(person.isYou)stringResource(R.string.you)else null,if(person.isOwner)stringResource(R.string.owner)else null).joinToString(" · "),color=Sea,style=MaterialTheme.typography.labelLarge)}
   if(family.isOwner){
    Button(onClick=onInvite,enabled=enabled&&family.members.size<6){Text(stringResource(R.string.invite_member))}
    invite?.let{
     SelectionContainerCompat(it.code)
     Text(stringResource(R.string.invite_help),style=MaterialTheme.typography.bodyMedium)
     OutlinedButton(onClick={clipboard.setText(AnnotatedString(it.code));copied=true}){Text(stringResource(if(copied)R.string.invite_copied else R.string.copy_invite))}
    }
   }
   HorizontalDivider()
   TextButton(onClick={confirmLeave=true},enabled=enabled){Text(stringResource(if(family.isOwner)R.string.delete_family else R.string.leave_family),color=MaterialTheme.colorScheme.error)}
  }
 }
 if(confirmLeave&&family!=null)AlertDialog(onDismissRequest={confirmLeave=false},title={Text(stringResource(if(family.isOwner)R.string.delete_family else R.string.leave_family))},text={Text(stringResource(if(family.isOwner)R.string.delete_help else R.string.leave_help))},confirmButton={TextButton(onClick={confirmLeave=false;onLeave()}){Text(stringResource(if(family.isOwner)R.string.delete_family else R.string.leave_family))}},dismissButton={TextButton(onClick={confirmLeave=false}){Text(stringResource(R.string.cancel))}})
}

@Composable private fun SelectionContainerCompat(code:String){androidx.compose.foundation.text.selection.SelectionContainer{Text(code,style=MaterialTheme.typography.titleMedium)}}
