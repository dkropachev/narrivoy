package com.bluegrain.narrivoy

// A new recording changes milliseconds, while the approved word IDs remain stable.
fun remapNarrationPosition(before:Edition,after:Edition,position:Long):Long {
 if(position<=0)return 0
 if(position>=before.duration)return after.duration
 val words=before.words
 val index=words.indexOfLast{it.start<=position}
 if(index<0)return 0
 val word=words[index]
 val replacement=after.words.find{it.id==word.id}?:return position.coerceIn(0,after.duration)
 val next=words.getOrNull(index+1)
 val oldEnd=next?.start?:before.duration
 val newEnd=next?.let{n->after.words.find{it.id==n.id}?.start}?:after.duration
 val fraction=(position-word.start).toDouble()/(oldEnd-word.start).coerceAtLeast(1)
 return (replacement.start+(newEnd-replacement.start)*fraction).toLong().coerceIn(0,after.duration)
}
