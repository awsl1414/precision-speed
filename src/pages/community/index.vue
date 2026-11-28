<script setup lang="ts">
import { onShow } from 'wevu'
import { syncTabBar } from '../../platform/wechat/navigation'

onShow(() => syncTabBar())
</script>

<template>
  <view />
</template>

<json>
{
  "navigationBarTitleText": "社区"
}
</json>
