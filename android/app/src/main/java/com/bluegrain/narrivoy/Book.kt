package com.bluegrain.narrivoy

import org.json.JSONObject
import org.json.JSONArray

fun JSONArray.objects()=(0 until length()).map{getJSONObject(it)}
data class Word(val id:String,val text:String,val start:Long,val end:Long,val meanings:Map<String,String>)
data class Passage(val id:String,val sceneId:String,val title:String,val text:String,val words:List<Word>)
data class Cue(val id:String,val sceneId:String,val layerId:String,val wordId:String,val action:String,val duration:Long,val repeat:Boolean)
data class Layer(val id:String,val asset:String,val x:Float,val y:Float,val width:Float)
data class Scene(val id:String,val title:String,val background:String,val layers:List<Layer>)
data class Edition(val language:String,val title:String,val audio:String,val duration:Long,val passages:List<Passage>,val cues:List<Cue>){val words get()=passages.flatMap{it.words}}
data class Book(val id:String,val version:Int,val author:String,val cover:String,val scenes:List<Scene>,val editions:Map<String,Edition>){
 companion object {
  fun parse(json:JSONObject):Book {
   require(json.getInt("formatVersion")==1){"Unsupported book format"}
   val scenes=json.getJSONArray("scenes").objects().map{s->Scene(s.getString("id"),s.getString("title"),s.getString("background"),s.getJSONArray("layers").objects().map{Layer(it.getString("id"),it.getString("asset"),it.getDouble("x").toFloat(),it.getDouble("y").toFloat(),it.getDouble("width").toFloat())})}
   require(scenes.size==6&&scenes.map{it.id}.distinct().size==6)
   val editions=listOf("es","en","ru").associateWith{lang->
    val e=json.getJSONObject("editions").getJSONObject(lang)
    require(e.getString("language")==lang&&e.getString("alignment")=="mfa"&&e.getBoolean("transcriptVerified"))
    val passages=e.getJSONArray("passages").objects().map{p->Passage(p.getString("id"),p.getString("sceneId"),p.getString("title").also{require(it.isNotBlank())},p.getString("text"),p.getJSONArray("words").objects().map{w->Word(w.getString("id"),w.getString("text"),w.getLong("start"),w.getLong("end"),listOf("es","en","ru").associateWith{w.getJSONObject("meanings").getString(it).also{v->require(v.isNotBlank())}})})}
    val cues=e.getJSONArray("cues").objects().map{c->Cue(c.getString("id"),c.getString("sceneId"),c.getString("layerId"),c.getString("wordId"),c.getString("action"),c.getLong("duration"),c.getBoolean("repeat"))}
    val edition=Edition(lang,e.getString("title"),e.getString("audio"),e.getLong("duration"),passages,cues)
    require(edition.duration>0&&passages.map{it.id}.distinct().size==passages.size&&passages.map{it.sceneId}.toSet()==scenes.map{it.id}.toSet())
    require(edition.words.map{it.id}.distinct().size==edition.words.size)
    var previous=0L
    passages.forEach{p->require(p.words.isNotEmpty()&&p.text.trim().split(Regex("\\s+")).joinToString(" ")==p.words.joinToString(" "){it.text});p.words.forEach{w->require(w.start>=previous&&w.end>w.start&&w.end<=edition.duration);previous=w.end}}
    require(cues.map{it.id}.distinct().size==cues.size)
    cues.forEach{c->require(c.duration in 100..120000&&c.action in listOf("drift","flicker","open","sweep"));val p=passages.single{it.sceneId==c.sceneId};require(p.words.any{it.id==c.wordId}&&scenes.single{it.id==c.sceneId}.layers.any{it.id==c.layerId})}
    json.getJSONArray("beats").objects().forEach{b->val cue=cues.single{it.id==b.getString("id")};require(cue.sceneId==b.getString("sceneId")&&cue.layerId==b.getString("layerId")&&cue.action==b.getString("action")&&cue.wordId==b.getJSONObject("words").getString(lang))}
    require(cues.size==json.getJSONArray("beats").length());edition
   }
   scenes.forEach{s->require(s.layers.map{it.id}.distinct().size==s.layers.size);s.layers.forEach{l->require(l.x in 0f..1f&&l.y in 0f..1f&&l.width>0&&l.width<=2)}}
   return Book(json.getString("id").also{require(it.matches(Regex("[a-z0-9][a-z0-9_-]{0,95}")))},json.getInt("version").also{require(it>0)},json.getString("author"),json.getString("cover"),scenes,editions)
  }
 }
 fun assets():Set<String> = setOf(cover)+scenes.flatMap{listOf(it.background)+it.layers.map{l->l.asset}}+editions.values.map{it.audio}
}
data class VisualLayer(val layer:Layer,val action:String?,val active:Boolean,val progress:Float)
data class VisualState(val scene:Scene,val passage:Passage,val activeWord:String?,val layers:List<VisualLayer>)
fun sceneState(book:Book,edition:Edition,position:Long,reduced:Boolean,visiblePassage:String?=null):VisualState{
 val time=position.coerceIn(0,edition.duration)
 val p=edition.passages.find{it.id==visiblePassage}?:edition.passages.lastOrNull{it.words.first().start<=time}?:edition.passages.first()
 val clock=if(visiblePassage!=null)p.words.last().end else time
 val scene=book.scenes.single{it.id==p.sceneId}
 return VisualState(scene,p,if(visiblePassage==null)edition.words.find{time>=it.start&&time<it.end}?.id else null,scene.layers.map{l->
  val cue=edition.cues.find{it.sceneId==scene.id&&it.layerId==l.id};val start=edition.words.find{it.id==cue?.wordId}?.start?:0
  val active=cue==null||clock>=start;val elapsed=(clock-start).coerceAtLeast(0)
  val progress=if(!active)0f else if(cue==null||reduced)1f else if(cue.repeat)(elapsed%cue.duration).toFloat()/cue.duration else (elapsed.toFloat()/cue.duration).coerceAtMost(1f)
  VisualLayer(l,cue?.action,active,progress)
 })
}
