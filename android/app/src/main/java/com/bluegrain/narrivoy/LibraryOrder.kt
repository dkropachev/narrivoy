package com.bluegrain.narrivoy

data class LibraryProgress(val reading:Boolean,val lastOpened:Long)

fun orderLibrary(books:List<InstalledBook>,progress:(InstalledBook)->LibraryProgress):List<InstalledBook> =
 books.map{it to progress(it)}.sortedWith(
  compareByDescending<Pair<InstalledBook,LibraryProgress>>{it.second.reading}
   .thenByDescending{if(it.second.reading)it.second.lastOpened else 0L}
 ).map{it.first}
