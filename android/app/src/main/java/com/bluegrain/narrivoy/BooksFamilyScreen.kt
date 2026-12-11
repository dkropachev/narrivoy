package com.bluegrain.narrivoy

import android.graphics.BitmapFactory
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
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
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import java.io.File

@Composable fun BooksFamilyScreen(model:ReaderModel,api:BooksApi,billing:BillingGateway,accountId:String?,freeRemaining:Int,wallet:WalletStatus?,onRefreshWallet:suspend ()->Unit,onRestore:()->Unit,onSignIn:()->Unit,onDeleteAccount:suspend ()->Unit,onClose:()->Unit){
 val state by model.ui.collectAsStateWithLifecycle()
 val context=LocalContext.current
 val activity=LocalActivity.current as? ComponentActivity
 val uriHandler=LocalUriHandler.current
 val scope=rememberCoroutineScope()
 var tab by rememberSaveable{mutableIntStateOf(0)}
 var membershipOpen by rememberSaveable{mutableStateOf(false)}
 var confirmDeletion by remember(accountId){mutableStateOf(false)}
 BackHandler(enabled=membershipOpen){membershipOpen=false}
 var busy by remember{mutableStateOf(false)}
 var error by remember{mutableStateOf<String?>(null)}
 var catalog by remember{mutableStateOf<List<CatalogBook>>(emptyList())}
 val owned=model.ownedIds()
 val memberIds=model.memberIds()
 var selectedBook by remember(accountId){mutableStateOf<CatalogBook?>(null)}
 var prices by remember{mutableStateOf<Map<String,String>>(emptyMap())}
 var remaining by remember{mutableIntStateOf(freeRemaining)}
 var family by remember(accountId){mutableStateOf<FamilySummary?>(null)}
 var familyLoaded by remember(accountId){mutableStateOf(accountId==null)}
 var invite by remember{mutableStateOf<FamilyInvite?>(null)}
 var refresh by remember{mutableIntStateOf(0)}
 val online=BuildConfig.BACKEND_URL.isNotBlank()&&BuildConfig.GOOGLE_WEB_CLIENT_ID.isNotBlank()
 fun task(block:suspend()->Unit){scope.launch{busy=true;error=null;try{block()}catch(e:CancellationException){throw e}catch(e:Exception){error=e.message?:context.getString(R.string.operation_failed)}finally{busy=false}}}
 suspend fun syncOwnership(){model.ownership(api.ownership());remaining=api.request("/me").getInt("freeRemaining")}
 LaunchedEffect(state.settings.language,accountId,refresh){
  if(!online)return@LaunchedEffect
  busy=true;error=null
  try{
   catalog=api.catalog(state.settings.language)
   if(accountId!=null){familyLoaded=false;family=api.family();familyLoaded=true;onRefreshWallet();syncOwnership()}
  }catch(e:CancellationException){throw e}catch(e:Exception){error=e.message?:context.getString(R.string.operation_failed)}finally{busy=false}
 }
 LaunchedEffect(wallet?.creditPacks,wallet?.memberships,refresh){
  prices=emptyMap()
  val products=wallet?:return@LaunchedEffect
  for(product in products.creditPacks+products.memberships){
   try {
    billing.price(product)?.let{prices=prices+(product.id to it)}
   }catch(e:CancellationException){throw e}catch(_:Exception){/* Other offers can still be available. */}
  }
 }
 selectedBook?.let { book ->
  AlertDialog(onDismissRequest={selectedBook=null},title={Text(book.title)},
   text={Text(pluralStringResource(R.plurals.redeem_confirm,book.creditPrice,book.creditPrice))},
   confirmButton={TextButton(onClick={selectedBook=null;task{api.redeem(book);onRefreshWallet();syncOwnership()}},enabled=!busy){Text(stringResource(R.string.redeem_confirm_action))}},
   dismissButton={TextButton(onClick={selectedBook=null}){Text(stringResource(R.string.cancel))}})
 }
 if(confirmDeletion){
  AlertDialog(onDismissRequest={confirmDeletion=false},title={Text(stringResource(R.string.delete_account))},
   text={Text(stringResource(R.string.delete_account_confirm))},
   confirmButton={TextButton(onClick={confirmDeletion=false;task{onDeleteAccount()}},enabled=!busy&&!state.busy){
    Text(stringResource(R.string.delete_account),color=MaterialTheme.colorScheme.error)
   }},
   dismissButton={TextButton(onClick={confirmDeletion=false}){Text(stringResource(R.string.cancel))}})
 }
 Surface(color=Paper,modifier=Modifier.fillMaxSize().testTag("books-family-screen")){
  Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing)){
   Row(Modifier.fillMaxWidth().padding(horizontal=12.dp,vertical=4.dp),verticalAlignment=Alignment.CenterVertically){
    if(membershipOpen)TextButton(onClick={membershipOpen=false}){
     Text(stringResource(if(tab==0)R.string.membership_back_shop else R.string.membership_back_preferences))
    }else TextButton(onClick=onClose){Text(stringResource(R.string.back_reading))}
    Spacer(Modifier.weight(1f))
    if(online)TextButton(onClick={refresh++},enabled=!busy){Text(stringResource(R.string.refresh))}
   }
   Text(stringResource(if(membershipOpen)R.string.membership_title else R.string.books_family),Modifier.padding(horizontal=24.dp,vertical=12.dp),style=MaterialTheme.typography.headlineLarge,fontFamily=FontFamily.Serif)
   val titles=listOf(R.string.shop,R.string.family,R.string.preferences)
   if(!membershipOpen)PrimaryTabRow(selectedTabIndex=tab,containerColor=Paper){titles.forEachIndexed{index,title->Tab(selected=tab==index,onClick={tab=index},text={Text(stringResource(title))})}}
   if(busy)LinearProgressIndicator(Modifier.fillMaxWidth())
   error?.let{Text(it,Modifier.padding(24.dp),color=MaterialTheme.colorScheme.error)}
   if(membershipOpen){
    MembershipSettings(wallet,prices,accountId!=null,online&&!busy&&!state.busy,onSignIn,
     onChoose={plan->
      if(accountId!=null && wallet!=null)task{
       val latest=api.wallet()
       if(latest.currentMembership!=wallet.currentMembership || (latest.currentMembership==null && latest.memberUntil>0)){
        onRefreshWallet()
        error=context.getString(R.string.membership_checkout_refresh)
       }else billing.buyMembership(plan,accountId,latest)
      }
     },onManage={product->task{openPlaySubscriptions(context,product)}},
     modifier=Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(24.dp))
    return@Column
   }
   if(tab!=2){
    if(!online)Text(stringResource(R.string.account_offline),Modifier.padding(horizontal=24.dp,vertical=16.dp),style=MaterialTheme.typography.bodyMedium,color=Sea)
    else Row(Modifier.fillMaxWidth().padding(horizontal=24.dp,vertical=8.dp),verticalAlignment=Alignment.CenterVertically){
     if(accountId==null)Button(onClick=onSignIn,enabled=!busy&&!state.busy){Text(stringResource(R.string.sign_in))}
     else{Text(stringResource(R.string.signed_in),Modifier.weight(1f),style=MaterialTheme.typography.labelLarge);TextButton(onClick=onRestore,enabled=!busy&&!state.busy){Text(stringResource(R.string.restore))}}
    }
   }
   when(tab){
    0->LazyColumn(Modifier.weight(1f).fillMaxWidth(),contentPadding=PaddingValues(24.dp),verticalArrangement=Arrangement.spacedBy(24.dp)){
     if(online&&accountId!=null){
      if(wallet!=null)item{
       Column(verticalArrangement=Arrangement.spacedBy(8.dp)){
        Text(stringResource(R.string.credit_balance,wallet.balance),style=MaterialTheme.typography.titleMedium)
        for(pack in wallet.creditPacks){
         val price=prices[pack.id]?:continue
         OutlinedButton(enabled=!busy&&!state.busy,onClick={task{billing.buy(pack,accountId)}}){Text(stringResource(R.string.buy_credits,pack.credits,price))}
        }
       }
      }
      if(remaining>0)item{Text(stringResource(R.string.free_choices,remaining),color=Sea)}
     }
     if(!BuildConfig.DEMO)item{OutlinedButton(onClick={error=null;membershipOpen=true}){Text(stringResource(R.string.membership_title))}}
     items(state.installed.filter{it.book.editions.containsKey(state.settings.language)},key={"installed-${it.book.id}"}){installed->
      val book=catalog.find{it.id==installed.book.id}
      val included=installed.book.id !in owned && installed.book.id in memberIds
      Row(horizontalArrangement=Arrangement.spacedBy(16.dp),verticalAlignment=Alignment.CenterVertically){
       val image=remember(installed.directory){BitmapFactory.decodeFile(File(installed.directory,installed.book.cover).path)?.asImageBitmap()}
       image?.let{Image(it,null,Modifier.width(76.dp).height(104.dp),contentScale=ContentScale.Crop)}
       Column(Modifier.weight(1f),verticalArrangement=Arrangement.spacedBy(8.dp)){
        Text(installed.book.editions.getValue(state.settings.language).title,style=MaterialTheme.typography.titleLarge,fontFamily=FontFamily.Serif)
        Text(installed.book.author,style=MaterialTheme.typography.bodyMedium)
        Text(stringResource(if(included)R.string.included_membership else R.string.in_library),color=Sea,style=MaterialTheme.typography.labelLarge)
        if(included&&book!=null)KeepBookAction(book,remaining,wallet,!busy&&accountId!=null,
         onClaim={task{api.claim(book.id);syncOwnership()}},onRedeem={selectedBook=book})
       }
      }
     }
     items(catalog.filter{c->state.installed.none{it.book.id==c.id}},key={it.id}){book->
      val permanent=book.id in owned
      val included=book.id in memberIds
      val enabled=accountId!=null&&!busy
      Column(verticalArrangement=Arrangement.spacedBy(8.dp)){
       Text(book.title,style=MaterialTheme.typography.titleLarge,fontFamily=FontFamily.Serif)
       Text(book.author,style=MaterialTheme.typography.bodyMedium,color=Sea)
       if(permanent||included){
        if(included&&!permanent)Text(stringResource(R.string.included_membership),color=Sea,style=MaterialTheme.typography.labelLarge)
        Button(enabled=enabled,onClick={task{api.download(book,model.store);model.reload()}}){Text(stringResource(R.string.download))}
       }
       if(!permanent)KeepBookAction(book,remaining,wallet,enabled,
        onClaim={task{api.claim(book.id);syncOwnership();api.download(book,model.store);model.reload()}},onRedeem={selectedBook=book})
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
     if(!BuildConfig.DEMO){
      OutlinedButton(onClick={error=null;membershipOpen=true}){Text(stringResource(R.string.membership_title))}
      if(online){
       TextButton(onClick={task{uriHandler.openUri(BuildConfig.BACKEND_URL.trimEnd('/')+"/privacy")}}){Text(stringResource(R.string.privacy_policy))}
       if(accountId!=null)TextButton(onClick={confirmDeletion=true},enabled=!busy&&!state.busy){
        Text(stringResource(R.string.delete_account),color=MaterialTheme.colorScheme.error)
       }
      }
      HorizontalDivider()
     }
     Text(stringResource(R.string.ui_language),style=MaterialTheme.typography.titleMedium)
     LanguagePicker(state.settings.uiLanguage,"ui-language"){lang->
      if(lang!=state.settings.uiLanguage){model.settings(state.settings.copy(uiLanguage=lang));activity?.recreate()}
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

@Composable private fun KeepBookAction(book:CatalogBook,freeRemaining:Int,wallet:WalletStatus?,enabled:Boolean,onClaim:()->Unit,onRedeem:()->Unit){
 if(freeRemaining>0){
  OutlinedButton(onClick=onClaim,enabled=enabled){Text(stringResource(R.string.choose_free))}
 }else{
  OutlinedButton(onClick=onRedeem,enabled=enabled&&(wallet?.balance?:0)>=book.creditPrice){
   Text(pluralStringResource(R.plurals.redeem_book,book.creditPrice,book.creditPrice))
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
