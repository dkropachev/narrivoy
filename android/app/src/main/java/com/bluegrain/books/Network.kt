package com.bluegrain.books

import android.app.Activity
import androidx.credentials.CredentialManager
import androidx.credentials.GetCredentialRequest
import com.google.android.libraries.identity.googleid.GetGoogleIdOption
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential
import com.android.billingclient.api.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.suspendCancellableCoroutine
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.File
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

data class CatalogBook(val id:String,val title:String,val author:String,val productId:String,val sha256:String,val size:Long,val version:Int)
data class FamilyMember(val id:String,val name:String,val isYou:Boolean,val isOwner:Boolean)
data class FamilySummary(val id:String,val name:String,val isOwner:Boolean,val members:List<FamilyMember>)
data class FamilyInvite(val code:String,val expiresAt:String)

class BooksApi(private val activity:Activity){
 private val client=OkHttpClient.Builder().connectTimeout(20,TimeUnit.SECONDS).readTimeout(60,TimeUnit.SECONDS).build()
 var token:String?=null;private set
 suspend fun signIn(silent:Boolean=false):String{
  require(BuildConfig.GOOGLE_WEB_CLIENT_ID.isNotBlank()){"Google sign-in needs a configured client ID"}
  val option=GetGoogleIdOption.Builder().setServerClientId(BuildConfig.GOOGLE_WEB_CLIENT_ID).setFilterByAuthorizedAccounts(silent).setAutoSelectEnabled(silent).build()
  val result=CredentialManager.create(activity).getCredential(activity,GetCredentialRequest.Builder().addCredentialOption(option).setPreferImmediatelyAvailableCredentials(silent).build())
  token=GoogleIdTokenCredential.createFrom(result.credential.data).idToken
  return request("/me").getString("accountId")
 }
 private fun url(path:String):String {require(BuildConfig.BACKEND_URL.startsWith("https://")){"Connect this build to an HTTPS book backend"};return BuildConfig.BACKEND_URL.trimEnd('/')+path}
 suspend fun request(path:String,body:JSONObject?=null):JSONObject=withContext(Dispatchers.IO){
  val r=Request.Builder().url(url(path));token?.let{r.header("Authorization","Bearer $it")};if(body!=null)r.post(body.toString().toRequestBody("application/json".toMediaType()))
  client.newCall(r.build()).execute().use{response->val json=JSONObject(response.body?.string()?:"{}");check(response.isSuccessful){json.optString("error","Backend unavailable")};json}
 }
 suspend fun catalog(lang:String):List<CatalogBook>{val json=request("/catalog?language=$lang");return json.getJSONArray("books").objects().map{CatalogBook(it.getString("id"),it.getString("title"),it.getString("author"),it.getString("productId"),it.getString("sha256"),it.getLong("size"),it.getInt("version"))}}
 suspend fun ownership():Set<String>{val a=request("/me/ownership").getJSONArray("bookIds");return (0 until a.length()).map{a.getString(it)}.toSet()}
 private fun parseFamily(json:JSONObject):FamilySummary?{
  val f=json.optJSONObject("family")?:return null
  return FamilySummary(f.getString("id"),f.getString("name"),f.getBoolean("isOwner"),f.getJSONArray("members").objects().map{FamilyMember(it.getString("id"),it.getString("name"),it.getBoolean("isYou"),it.getBoolean("isOwner"))})
 }
 suspend fun family():FamilySummary?=parseFamily(request("/me/family"))
 suspend fun createFamily(name:String,displayName:String):FamilySummary?=parseFamily(request("/me/family",JSONObject().put("name",name).put("displayName",displayName)))
 suspend fun joinFamily(code:String,displayName:String):FamilySummary?=parseFamily(request("/me/family/join",JSONObject().put("code",code.trim()).put("displayName",displayName)))
 suspend fun invite():FamilyInvite{val i=request("/me/family/invitations",JSONObject());return FamilyInvite(i.getString("code"),i.getString("expiresAt"))}
 suspend fun leaveFamily(){request("/me/family/leave",JSONObject())}
 suspend fun claim(id:String){request("/books/$id/claim",JSONObject())}
 suspend fun verify(id:String,purchaseToken:String)=request("/books/$id/purchases",JSONObject().put("token",purchaseToken))
 suspend fun download(book:CatalogBook,store:BookStore):InstalledBook=withContext(Dispatchers.IO){
  require(book.id.matches(Regex("[a-z0-9-]+"))&&book.sha256.matches(Regex("[a-f0-9]{64}"))&&book.size in 1..200L*1024*1024)
  val partial=File(activity.filesDir,"${book.id}-${book.sha256}.partial");if(partial.length()>book.size)partial.delete()
  if(partial.length()<book.size){
   val start=partial.length();val request=Request.Builder().url(url("/books/${book.id}/package")).header("Authorization","Bearer ${token?:error("Sign in before downloading")}").header("Accept-Encoding","identity")
   if(start>0)request.header("Range","bytes=$start-").header("If-Range","\"${book.sha256}\"")
   client.newCall(request.build()).execute().use{r->
    check(r.code==200||r.code==206){"Download interrupted (${r.code}); sign in or retry"}
    val append=r.code==206&&start>0
    if(r.code==206)require(r.header("Content-Range")=="bytes $start-${book.size-1}/${book.size}")
    r.body!!.byteStream().use{input->java.io.FileOutputStream(partial,append).use{out->val bytes=ByteArray(65536);var total=if(append)start else 0L;while(true){val n=input.read(bytes);if(n<0)break;total+=n;require(total<=book.size);out.write(bytes,0,n)}}}
   }
  }
  check(partial.length()==book.size){"Download interrupted; tap Download to resume"}
  if(sha256(partial)!=book.sha256){partial.delete();error("Download checksum mismatch; please retry")}
  store.install(partial,book.sha256).also{partial.delete()}
 }
}
class BillingGateway(private val activity:Activity,private val onPurchases:(List<Purchase>)->Unit,private val onError:(String)->Unit){
 private val client=BillingClient.newBuilder(activity).enablePendingPurchases(PendingPurchasesParams.newBuilder().enableOneTimeProducts().build()).enableAutoServiceReconnection().setListener{result,purchases->if(result.responseCode==BillingClient.BillingResponseCode.OK)onPurchases(purchases?:emptyList()) else if(result.responseCode!=BillingClient.BillingResponseCode.USER_CANCELED)onError("Google Play: ${result.debugMessage}")}.build()
 private suspend fun connected(){if(client.isReady)return;suspendCancellableCoroutine<Unit>{c->client.startConnection(object:BillingClientStateListener{override fun onBillingServiceDisconnected(){};override fun onBillingSetupFinished(result:BillingResult){if(!c.isActive)return;if(result.responseCode==BillingClient.BillingResponseCode.OK)c.resume(Unit)else c.resumeWithException(IllegalStateException("Google Play unavailable: ${result.debugMessage}"))}})}}
 suspend fun buy(book:CatalogBook,accountId:String){
  connected();val product=QueryProductDetailsParams.Product.newBuilder().setProductId(book.productId).setProductType(BillingClient.ProductType.INAPP).build()
  val details=suspendCancellableCoroutine<ProductDetails>{c->client.queryProductDetailsAsync(QueryProductDetailsParams.newBuilder().setProductList(listOf(product)).build()){r,result->if(!c.isActive)return@queryProductDetailsAsync;val d=result.productDetailsList.firstOrNull();if(r.responseCode==BillingClient.BillingResponseCode.OK&&d!=null)c.resume(d)else c.resumeWithException(IllegalStateException("This book is not available in Google Play"))}}
  val item=BillingFlowParams.ProductDetailsParams.newBuilder().setProductDetails(details).build()
  val result=client.launchBillingFlow(activity,BillingFlowParams.newBuilder().setObfuscatedAccountId(accountId).setProductDetailsParamsList(listOf(item)).build())
  check(result.responseCode==BillingClient.BillingResponseCode.OK){result.debugMessage}
 }
 suspend fun restore(){connected();suspendCancellableCoroutine<Unit>{c->client.queryPurchasesAsync(QueryPurchasesParams.newBuilder().setProductType(BillingClient.ProductType.INAPP).build()){r,purchases->if(!c.isActive)return@queryPurchasesAsync;if(r.responseCode==BillingClient.BillingResponseCode.OK){onPurchases(purchases);c.resume(Unit)}else c.resumeWithException(IllegalStateException("Purchase restoration failed"))}}}
 fun close(){client.endConnection()}
}
