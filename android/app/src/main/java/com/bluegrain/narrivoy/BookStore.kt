package com.bluegrain.narrivoy

import android.content.Context
import java.io.File
import java.security.MessageDigest
import java.util.UUID
import java.util.zip.ZipFile
import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.io.RandomAccessFile

fun sha256(file:File):String {val digest=MessageDigest.getInstance("SHA-256");file.inputStream().use{input->val b=ByteArray(65536);while(true){val n=input.read(b);if(n<0)break;digest.update(b,0,n)}};return digest.digest().joinToString(""){"%02x".format(it)}}
data class InstalledBook(val book:Book,val directory:File)
class BookStore(private val context:Context){
 private val root=File(context.filesDir,"books").also{it.mkdirs()}
 @Synchronized fun install(archive:File,expectedHash:String?=null):InstalledBook{
  if(expectedHash!=null)require(sha256(archive)==expectedHash){"Download checksum mismatch; retry the download"}
  val staging=File(root,".install-${UUID.randomUUID()}").also{it.mkdirs()}
  try {
   ZipFile(archive).use{zip->
    val entries=zip.entries().asSequence().toList();require(entries.size<=1024&&entries.map{it.name}.distinct().size==entries.size)
    var total=0L
    for(e in entries){require(!e.isDirectory&&e.name.matches(Regex("[A-Za-z0-9_/-]+\\.(json|png|jpg|webp|wav|mp3|m4a)"))&&!e.name.startsWith("/")&&e.name.split('/').none{it==".."||it=="."||it.isBlank()}){"Invalid book archive path"};require(e.size>=0);total+=e.size;require(total<=200L*1024*1024){"Book package too large"}
     val out=File(staging,e.name);out.parentFile!!.mkdirs();zip.getInputStream(e).use{input->out.outputStream().use{output->var actual=0L;val bytes=ByteArray(65536);while(true){val n=input.read(bytes);if(n<0)break;actual+=n;require(actual<=e.size);output.write(bytes,0,n)};require(actual==e.size)}}
    }
    val checks=JSONObject(File(staging,"checksums.json").readText());val names=checks.keys().asSequence().toSet()
    require(entries.map{it.name}.toSet()==names+"checksums.json"){"Unlisted package file"}
    for(name in names){val checksum=checks.getString(name);require(checksum.matches(Regex("[a-f0-9]{64}"))&&sha256(File(staging,name))==checksum){"Book checksum mismatch"}}
    val b=Book.parse(JSONObject(File(staging,"book.json").readText()))
    require((b.assets()+setOf("book.json","source.json","narration.json")).all{it in names}){"Missing package asset"}
    fun normalized(text:String)=Regex("[\\p{L}\\p{N}]+(?:['’][\\p{L}]+)*").findAll(java.text.Normalizer.normalize(text.lowercase(java.util.Locale.ROOT),java.text.Normalizer.Form.NFC)).joinToString(" "){it.value.replace('’','\'')}
    val proof=JSONObject(File(staging,"narration.json").readText()).getJSONObject("editions")
    for((language,base)in b.editions)for(narrationId in listOf("default")+base.narrations.map{it.id}){
     val edition=base.narration(narrationId)
     val audio=File(staging,edition.audio);val evidence=if(narrationId=="default")proof.getJSONObject(language) else proof.getJSONObject(language).getJSONObject("narrations").getJSONObject(narrationId)
     require(evidence.getString("audioSha256")==sha256(audio)&&normalized(evidence.getString("transcript"))==normalized(edition.passages.joinToString(" "){it.text})){"Narration evidence mismatch"}
     val bytes=ByteArray(44);RandomAccessFile(audio,"r").use{it.readFully(bytes)};val header=ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
     require(String(bytes,0,4)=="RIFF"&&String(bytes,8,4)=="WAVE"&&String(bytes,36,4)=="data"&&header.getShort(20).toInt()==1&&header.getShort(34).toInt()==16)
     val rate=header.getInt(24);val channels=header.getShort(22).toInt();val size=header.getInt(40).toLong()
     require(rate>0&&channels>0&&size==audio.length()-44&&kotlin.math.abs(size.toDouble()/(rate*channels*2)*1000-edition.duration)<=2){"Narration duration mismatch"}
    }
    val source=JSONObject(File(staging,"source.json").readText())
    require(source.getString("language")==b.sourceLanguage&&normalized(source.getJSONArray("passages").objects().joinToString(" "){it.getString("text")})==normalized(b.editions.getValue(b.sourceLanguage).passages.joinToString(" "){it.text}))
    val destination=File(root,"${b.id}-v${b.version}-${sha256(archive).take(12)}")
    if(destination.exists())staging.deleteRecursively()
    else require(staging.renameTo(destination)){"Cannot finish book installation"}
    // Atomic pointer changes only after a complete verified installation.
    val pointer=File(root,".${b.id}.pointer.tmp");pointer.writeText(destination.name);require(pointer.renameTo(File(root,"${b.id}.pointer")))
    return InstalledBook(b,destination)
   }
  }finally{staging.deleteRecursively()}
 }
 fun installed():List<InstalledBook> = root.listFiles()?.filter{it.name.endsWith(".pointer")}?.mapNotNull{p->runCatching{val dir=File(root,p.readText());require(dir.parentFile==root);InstalledBook(Book.parse(JSONObject(File(dir,"book.json").readText())),dir)}.getOrNull()}?:emptyList()
 fun revision(id:String,version:Int):InstalledBook? = root.listFiles()?.asSequence()?.filter{it.isDirectory&&it.name.startsWith("$id-v$version-")}?.mapNotNull{dir->runCatching{InstalledBook(Book.parse(JSONObject(File(dir,"book.json").readText())),dir)}.getOrNull()}?.firstOrNull{it.book.id==id&&it.book.version==version}
 fun asset(installed:InstalledBook,path:String):File {require(path in installed.book.assets());return File(installed.directory,path)}
}
