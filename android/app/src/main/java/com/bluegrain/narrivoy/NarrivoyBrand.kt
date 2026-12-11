package com.bluegrain.narrivoy

import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp

@Composable fun NarrivoyBrand(modifier:Modifier=Modifier){
 Row(modifier,horizontalArrangement=Arrangement.spacedBy(12.dp),verticalAlignment=Alignment.CenterVertically){
  Image(painterResource(R.drawable.narrivoy_brand_mark),contentDescription=null,modifier=Modifier.size(40.dp).clip(RoundedCornerShape(10.dp)))
  Text(stringResource(R.string.app_name),style=MaterialTheme.typography.headlineSmall,fontFamily=FontFamily.Serif,color=Sea)
 }
}
