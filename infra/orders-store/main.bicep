// The private order store the ticketing app writes to (ORDER_STORE_ACCOUNT_URL): a storage account that only a private endpoint can reach, in its own
// virtual network, which the web app joins through regional VNet integration. Deploy it into the web app's resource group.
//
//   az deployment group create --resource-group <group> --template-file infra/orders-store/main.bicep \
//     --parameters namePrefix=<prefix> siteName=<web app name> siteSuffix=<8 characters of the web app name>
targetScope = 'resourceGroup'

@description('Short lowercase prefix the other resources of this deployment share.')
@minLength(2)
@maxLength(20)
param namePrefix string

@description('Name of the existing web app that writes the orders.')
param siteName string

@description('Eight lowercase hex characters that make the storage account name unique; the last eight characters of the web app name.')
@minLength(8)
@maxLength(8)
param siteSuffix string

param location string = resourceGroup().location

@description('Address space of the new virtual network. It must not overlap anything the web app reaches.')
param addressSpace string = '10.60.0.0/24'

@description('Blob container the app writes orders to (ORDER_STORE_CONTAINER). The app does not create it.')
param containerName string = 'orders'

@description('Tags for every resource. The sreSlot tag is always added: the scenario scripts only touch a zone that carries it.')
param tags object = {}

var slotTags = union(tags, {
  sreSlot: 'cross-layer'
})
var virtualNetworkName = 'vnet-${namePrefix}-ticketing'
var integrationSubnetName = 'snet-appsvc-integration'
var privateEndpointSubnetName = 'snet-private-endpoints'
var storageAccountName = 'st${take(toLower(replace(namePrefix, '-', '')), 12)}${siteSuffix}'
var orderIdentityName = 'id-${namePrefix}-ticketing-orders'
var privateEndpointName = 'pe-${namePrefix}-ticketing-orders-blob'
var privateDnsZoneName = 'privatelink.blob.${environment().suffixes.storage}'
var storageBlobDataContributorRoleId = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'

resource virtualNetwork 'Microsoft.Network/virtualNetworks@2024-05-01' = {
  name: virtualNetworkName
  location: location
  tags: slotTags
  properties: {
    addressSpace: {
      addressPrefixes: [addressSpace]
    }
    subnets: [
      {
        name: integrationSubnetName
        properties: {
          addressPrefix: cidrSubnet(addressSpace, 26, 0)
          delegations: [
            {
              name: 'appservice'
              properties: {
                serviceName: 'Microsoft.Web/serverFarms'
              }
            }
          ]
        }
      }
      {
        name: privateEndpointSubnetName
        properties: {
          addressPrefix: cidrSubnet(addressSpace, 27, 2)
        }
      }
    ]
  }
}

resource integrationSubnet 'Microsoft.Network/virtualNetworks/subnets@2024-05-01' existing = {
  parent: virtualNetwork
  name: integrationSubnetName
}

resource privateEndpointSubnet 'Microsoft.Network/virtualNetworks/subnets@2024-05-01' existing = {
  parent: virtualNetwork
  name: privateEndpointSubnetName
}

resource site 'Microsoft.Web/sites@2024-04-01' existing = {
  name: siteName
}

resource siteIntegration 'Microsoft.Web/sites/networkConfig@2024-04-01' = {
  parent: site
  name: 'virtualNetwork'
  properties: {
    subnetResourceId: integrationSubnet.id
    swiftSupported: true
  }
}

resource orderIdentity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: orderIdentityName
  location: location
  tags: slotTags
}

resource storageAccount 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: storageAccountName
  location: location
  tags: slotTags
  sku: {
    name: 'Standard_LRS'
  }
  kind: 'StorageV2'
  properties: {
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false
    defaultToOAuthAuthentication: true
    publicNetworkAccess: 'Disabled'
    networkAcls: {
      defaultAction: 'Deny'
      bypass: 'None'
    }
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storageAccount
  name: 'default'
}

resource ordersContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: containerName
  properties: {
    publicAccess: 'None'
  }
}

resource appStorageRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(ordersContainer.id, orderIdentity.id, storageBlobDataContributorRoleId)
  scope: ordersContainer
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', storageBlobDataContributorRoleId)
    principalId: orderIdentity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource privateEndpoint 'Microsoft.Network/privateEndpoints@2024-05-01' = {
  name: privateEndpointName
  location: location
  tags: slotTags
  properties: {
    subnet: {
      id: privateEndpointSubnet.id
    }
    privateLinkServiceConnections: [
      {
        name: 'blob'
        properties: {
          privateLinkServiceId: storageAccount.id
          groupIds: ['blob']
        }
      }
    ]
  }
}

resource privateDnsZone 'Microsoft.Network/privateDnsZones@2020-06-01' = {
  name: privateDnsZoneName
  location: 'global'
  tags: slotTags
}

resource privateEndpointDns 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups@2024-05-01' = {
  parent: privateEndpoint
  name: 'default'
  properties: {
    privateDnsZoneConfigs: [
      {
        name: 'blob'
        properties: {
          privateDnsZoneId: privateDnsZone.id
        }
      }
    ]
  }
}

output storageAccountName string = storageAccount.name
output blobEndpoint string = storageAccount.properties.primaryEndpoints.blob
output orderIdentityClientId string = orderIdentity.properties.clientId
